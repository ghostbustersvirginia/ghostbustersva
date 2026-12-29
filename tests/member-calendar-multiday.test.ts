import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectPointers, selectThreads } from "../src/lib/db/discord-threads";
import { createTestDb, type TestDb } from "./helpers/test-db";

/* --- Fakes ---------------------------------------------------------------- */

const kv = vi.hoisted(() => new Map<string, string>());
const fakeRedis = vi.hoisted(() => ({
  get: async (key: string) => kv.get(key) ?? null,
  mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
  set: async (key: string, value: string, opts?: { nx?: boolean }) => {
    if (opts?.nx && kv.has(key)) return null;
    kv.set(key, value);
    return "OK";
  },
  del: async (key: string) => (kv.delete(key) ? 1 : 0),
}));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  getRedis: () => fakeRedis,
  withLock: (_key: string, fn: () => Promise<unknown>) => fn(),
}));

const CAL = "cal@group.calendar.google.com";
const GUILD = "998292963127988284";
vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: {
    discordEnabled: () => true,
    photosEnabled: () => false,
    discordGuildId: () => GUILD,
    discordEventsChannelId: () => "222",
    discordClientId: () => "999",
    calendarId: () => CAL,
    groupAddresses: () => ["all-members@ghostbustersva.com"],
    siteOrigin: () => "https://ghostbustersva.com",
  },
}));

/** A fake calendar the Google helpers read from. */
const calendar = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock("../src/lib/member-calendar/server/google-api", () => {
  class GoogleApiError extends Error {
    constructor(
      public status: number,
      public reason: string,
    ) {
      super(reason);
    }
  }
  return {
    GoogleApiError,
    listCalendarEvents: vi.fn(async () => [...calendar.values()]),
    getCalendarEvent: vi.fn(async (_cal: string, id: string) => calendar.get(id) ?? null),
    listEventInstances: vi.fn(async () => []),
    patchEventPrivateProperties: vi.fn(
      async (_cal: string, id: string, _etag: string, props: Record<string, string>) => {
        const event = calendar.get(id)!;
        event.extendedProperties = { private: props };
      },
    ),
  };
});

const discord = vi.hoisted(() => ({
  createPublicThread: vi.fn(),
  postMessage: vi.fn(),
  archiveThread: vi.fn(),
  addThreadMember: vi.fn(),
  removeThreadMember: vi.fn(),
  unarchiveThread: vi.fn(),
}));
vi.mock("../src/lib/member-calendar/server/discord", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/discord")>()),
  ...discord,
}));

const refresh = vi.hoisted(() => ({ requestThreadRefresh: vi.fn() }));
vi.mock("../src/lib/member-calendar/server/discord-refresh", () => refresh);

const links = vi.hoisted(() => new Map<string, string>());
const memberStore = vi.hoisted(() => ({
  addMemberSeries: vi.fn(),
  removeMemberSeries: vi.fn(),
  getMemberSeries: vi.fn(async () => []),
  getDiscordLink: vi.fn(async (email: string) =>
    links.has(email) ? { id: links.get(email)!, username: email } : null,
  ),
}));
vi.mock("../src/lib/member-calendar/server/discord-store", () => memberStore);

import {
  chooseKeptThread,
  groupDays,
  isDayCandidate,
  normalizeTitle,
  sameMultiDay,
  splitDaySuffix,
} from "../src/lib/member-calendar/server/day-groups";
import {
  ensureThreadFor,
  mergedNotice,
  sweepDayGroups,
} from "../src/lib/member-calendar/server/discord-multiday";
import { leaveSeriesThread } from "../src/lib/member-calendar/server/discord-rsvp";
import {
  decodeMultiDaySignature,
  encodeMultiDaySignature,
  multiDayChangeNotice,
  multiDaySignature,
  renderSummary,
  type SummaryInput,
} from "../src/lib/member-calendar/server/discord-summary";
import {
  getThreadRecordsFollowing,
  resolveThreadKeys,
} from "../src/lib/member-calendar/server/discord-threads";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";

/* --- Helpers -------------------------------------------------------------- */

const NOW = Date.parse("2026-12-14T12:00:00-05:00");

function day(id: string, title: string, start: string, hours = 8, extra: object = {}) {
  const startMs = Date.parse(start);
  return {
    id,
    etag: '"1"',
    status: "confirmed",
    summary: title,
    start: { dateTime: new Date(startMs).toISOString() },
    end: { dateTime: new Date(startMs + hours * 3600e3).toISOString() },
    attendees: [],
    ...extra,
  } as GoogleEvent;
}

const sat = () =>
  day("sat1", "Central - Totally Rad (Saturday)", "2027-01-30T07:00:00-05:00", 10, {
    location: "Richmond Raceway",
  });
const sun = () =>
  day("sun1", "Central - Totally Rad (Sunday)", "2027-01-31T09:30:00-05:00", 7.5, {
    location: "Richmond Raceway",
  });

function useCalendar(...events: GoogleEvent[]) {
  calendar.clear();
  for (const event of events) calendar.set(event.id, structuredClone(event) as never);
}

// Records and pointers are read back from Neon; seeds can still go to Redis,
// which the fallback copies over (PRD 022, R5.6).
const record = async (key: string) => (await selectThreads(pg.db, [key])).get(key) ?? null;
const pointer = async (id: string) => (await selectPointers(pg.db, [id])).get(id) ?? null;
function seedThread(key: string, threadId: string, extra: object = {}) {
  kv.set(
    `discord-thread:${key}`,
    JSON.stringify({
      threadId,
      url: `https://discord.com/channels/${GUILD}/${threadId}`,
      createdAt: 1000,
      ...extra,
    }),
  );
}

// Thread records, pointers and the board record live in Neon (PRD 022, R5).
let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
});
afterEach(async () => {
  await pg.close();
});

beforeEach(() => {
  kv.clear();
  links.clear();
  calendar.clear();
  vi.clearAllMocks();
  vi.setSystemTime(NOW);
  let thread = 500;
  discord.createPublicThread.mockImplementation(async () => ({ id: String(thread++), type: 11 }));
  let message = 900;
  discord.postMessage.mockImplementation(async (channel: string) => ({
    id: String(message++),
    channel_id: channel,
  }));
  discord.archiveThread.mockResolvedValue({});
  discord.addThreadMember.mockResolvedValue(undefined);
  discord.removeThreadMember.mockResolvedValue(undefined);
});

/* --- R1: recognising days -------------------------------------------------- */

describe("day suffixes", () => {
  it.each([
    ["Totally Rad (Saturday)", "Totally Rad", "(Saturday)"],
    ["Totally Rad (sat)", "Totally Rad", "(sat)"],
    ["Totally Rad ( Thurs )", "Totally Rad", "( Thurs )"],
    ["Totally Rad (Day 2)", "Totally Rad", "(Day 2)"],
    ["Totally Rad (day12)", "Totally Rad", "(day12)"],
  ])("splits %s", (title, base, label) => {
    expect(splitDaySuffix(title)).toEqual({ base, label });
  });

  it.each(["Totally Rad", "Totally Rad (Interest)", "(Saturday)", "Rad (Day 0)", "Rad (Satur)"])(
    "finds no suffix in %s",
    (title) => {
      expect(splitDaySuffix(title)).toBeNull();
    },
  );

  it("compares titles without case, extra spaces or dash spacing", () => {
    expect(normalizeTitle("Central - Totally  Rad")).toBe(normalizeTitle("central -totally rad"));
  });

  it("only treats live one-off events as days", () => {
    expect(isDayCandidate(sat())).toBe(true);
    expect(isDayCandidate({ ...sat(), recurringEventId: "s" })).toBe(false);
    expect(isDayCandidate({ ...sat(), status: "cancelled" })).toBe(false);
    expect(isDayCandidate({ ...sat(), summary: "Totally Rad" })).toBe(false);
  });

  it("matches days within 6 days, but not next year's", () => {
    expect(sameMultiDay(sat(), sun())).toBe(true);
    const later = day("x", "Central - Totally Rad (Monday)", "2027-02-05T07:00:00-05:00");
    expect(sameMultiDay(sat(), later)).toBe(true);
    const tooLate = day("w", "Central - Totally Rad (Day 8)", "2027-02-06T09:00:00-05:00");
    expect(sameMultiDay(sat(), tooLate)).toBe(false);
    const nextYear = day("y", "Central - Totally Rad (Saturday)", "2028-01-29T07:00:00-05:00");
    expect(sameMultiDay(sat(), nextYear)).toBe(false);
    const other = day("z", "Central - Other Fest (Sunday)", "2027-01-31T09:00:00-05:00");
    expect(sameMultiDay(sat(), other)).toBe(false);
  });

  it("groups days and leaves everything else out", () => {
    const groups = groupDays([
      sun(),
      day("plain", "Meeting", "2027-01-30T19:00:00-05:00"),
      sat(),
      day("o1", "Other (Sat)", "2027-01-30T09:00:00-05:00"),
    ]);
    expect(groups.map((g) => g.map((e) => e.id))).toEqual([["sat1", "sun1"], ["o1"]]);
  });

  it("keeps an Apollo thread, else the oldest", () => {
    const threads = [
      { key: "a", threadId: "1", createdAt: 300 },
      { key: "b", threadId: "2", createdAt: 100 },
      { key: "c", threadId: "3", createdAt: 200 },
    ];
    expect(chooseKeptThread(threads, new Set()).key).toBe("b");
    expect(chooseKeptThread(threads, new Set(["3"])).key).toBe("c");
  });
});

/* --- R5, R7: summary and notices -------------------------------------------- */

describe("multi-day summary", () => {
  const input = (overrides: Partial<{ sunCancelled: boolean }> = {}): SummaryInput => ({
    kind: "multi-day",
    title: "Central - Totally Rad",
    days: [
      { event: sat(), counts: { yes: 6, maybe: 2, no: 1 } as never, cancelled: false },
      {
        event: { ...sun(), location: "Raceway Lot B" },
        counts: { yes: 0, maybe: 0, no: 0 } as never,
        cancelled: overrides.sunCancelled ?? false,
      },
    ],
  });

  it("has one row per day with times and Yes/Maybe counts", () => {
    const { content } = renderSummary(input(), NOW);
    expect(content).toContain("**Central - Totally Rad**");
    expect(content).toContain("📅 Sat, Jan 30 – Sun, Jan 31");
    expect(content).toContain("📍 Richmond Raceway");
    expect(content).toContain("Sat, Jan 30 · 7:00 AM–5:00 PM · ✅ 6 · ❔ 2");
    expect(content).toContain("Sun, Jan 31 · 9:30 AM–5:00 PM · no RSVPs yet · 📍 Raceway Lot B");
    expect(content).toContain("members/calendar?event=sat1");
    expect(content).not.toContain("❌");
  });

  it("strikes through a cancelled day", () => {
    expect(renderSummary(input({ sunCancelled: true }), NOW).content).toContain(
      "~~Sun, Jan 31~~ · cancelled",
    );
  });

  it("says when every day has ended", () => {
    const after = Date.parse("2027-02-02T12:00:00-05:00");
    expect(renderSummary(input(), after).content).toContain("This event has ended.");
  });

  it("round-trips its signature", () => {
    const signature = multiDaySignature(input() as never);
    expect(decodeMultiDaySignature(encodeMultiDaySignature(signature))).toEqual(signature);
    expect(decodeMultiDaySignature('["a","b","c","d"]')).toBeNull();
  });

  it("announces added, moved, relocated and cancelled days", () => {
    const before = multiDaySignature(input() as never);
    const after = structuredClone(before);
    after.days[0].start = "2027-01-30T13:00:00.000Z"; // 8:00 AM
    after.days[0].location = "Lot C";
    after.days[1].cancelled = true;
    after.days.push({
      id: "mon1",
      start: "2027-02-01T14:00:00.000Z",
      end: "2027-02-01T18:00:00.000Z",
      location: "",
      cancelled: false,
    });
    const notice = multiDayChangeNotice(before, after)!;
    expect(notice).toContain("🕒 Sat, Jan 30: Time changed: 7:00 AM–5:00 PM → 8:00 AM–5:00 PM");
    expect(notice).toContain("📍 Sat, Jan 30: Location changed: Richmond Raceway → Lot C");
    expect(notice).toContain("❌ Sun, Jan 31 was cancelled");
    expect(notice).toContain("📅 Added: Mon, Feb 1, 9:00 AM–1:00 PM");
  });

  it("treats a deleted day as cancelled and ignores a suffix-only change", () => {
    const before = multiDaySignature(input() as never);
    const deleted = { ...before, days: [before.days[0]] };
    expect(multiDayChangeNotice(before, deleted)).toContain("❌ Sun, Jan 31 was cancelled");
    expect(multiDayChangeNotice(before, structuredClone(before))).toBeNull();
  });
});

/* --- R2: pointers ----------------------------------------------------------- */

describe("pointers", () => {
  it("follows chains left by merges", async () => {
    kv.set("discord-thread-group:c", "b");
    kv.set("discord-thread-group:b", "a");
    const owners = await resolveThreadKeys(["a", "b", "c", "d"]);
    expect([...owners]).toEqual([
      ["a", "a"],
      ["b", "a"],
      ["c", "a"],
      ["d", "d"],
    ]);
  });

  it("finds a day's thread through its pointer", async () => {
    seedThread("sat1", "700");
    kv.set("discord-thread-group:sun1", "sat1");
    const found = await getThreadRecordsFollowing(["sun1"]);
    expect(found.get("sun1")?.key).toBe("sat1");
    expect(found.get("sun1")?.record.threadId).toBe("700");
  });
});

/* --- R3: one thread ------------------------------------------------------- */

describe("ensureThreadFor", () => {
  it("starts one thread named with the base title and links every day", async () => {
    useCalendar(sat(), sun());
    const found = await ensureThreadFor(sat());
    expect(found?.key).toBe("sat1");
    expect(discord.createPublicThread).toHaveBeenCalledWith("222", "Central - Totally Rad");
    expect((await record("sat1"))?.days).toEqual(["sat1", "sun1"]);
    expect(await pointer("sun1")).toBe("sat1");
    const url = `https://discord.com/channels/${GUILD}/500`;
    expect(calendar.get("sat1")?.extendedProperties).toEqual({
      private: { discordThreadUrl: url },
    });
    expect(calendar.get("sun1")?.extendedProperties).toEqual({
      private: { discordThreadUrl: url },
    });

    // An RSVP on the other day joins the same thread.
    const again = await ensureThreadFor(calendar.get("sun1") as unknown as GoogleEvent);
    expect(again?.key).toBe("sat1");
    expect(discord.createPublicThread).toHaveBeenCalledTimes(1);
  });

  it("adds a day created later to the existing thread", async () => {
    useCalendar(sat());
    await ensureThreadFor(sat());
    useCalendar(sat(), sun());
    const found = await ensureThreadFor(sun());
    expect(found?.key).toBe("sat1");
    expect((await record("sat1"))?.days).toEqual(["sat1", "sun1"]);
    expect(discord.createPublicThread).toHaveBeenCalledTimes(1);
  });

  it("leaves events without a day suffix on their own thread", async () => {
    const plain = day("plain", "Meeting", "2027-01-30T19:00:00-05:00");
    useCalendar(plain, sat());
    const found = await ensureThreadFor(plain);
    expect(found?.key).toBe("plain");
    expect(discord.createPublicThread).toHaveBeenCalledWith("222", "Meeting");
  });
});

/* --- R6: merging ------------------------------------------------------------ */

describe("merging", () => {
  const going = (email: string) => ({ email, responseStatus: "accepted" });

  it("keeps the oldest thread, moves members and closes the other", async () => {
    useCalendar(
      { ...sat(), attendees: [going("a@x.com")] } as GoogleEvent,
      { ...sun(), attendees: [going("b@x.com")] } as GoogleEvent,
    );
    seedThread("sat1", "700", { createdAt: 100 });
    seedThread("sun1", "800", { createdAt: 200 });
    links.set("a@x.com", "u1");
    links.set("b@x.com", "u2");

    const found = await ensureThreadFor(calendar.get("sun1") as unknown as GoogleEvent);
    expect(found?.key).toBe("sat1");
    expect(await record("sun1")).toBeNull();
    expect(await pointer("sun1")).toBe("sat1");
    expect(discord.addThreadMember.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ["700", "u1"],
      ["700", "u2"],
    ]);
    expect(memberStore.addMemberSeries).toHaveBeenCalledWith("b@x.com", "sat1");
    expect(discord.postMessage).toHaveBeenCalledWith("800", mergedNotice("700"));
    expect(discord.archiveThread).toHaveBeenCalledWith("800", expect.any(String));
    expect(discord.createPublicThread).not.toHaveBeenCalled();
  });

  it("keeps the Apollo thread linked from a day, whatever its age", async () => {
    const apollo = `https://discord.com/channels/${GUILD}/1233635927490826340/1500000000000000800`;
    useCalendar(sat(), { ...sun(), description: apollo } as GoogleEvent);
    seedThread("sat1", "1500000000000000700", { createdAt: 100 });
    seedThread("sun1", "1500000000000000800", { createdAt: 200 });
    const found = await ensureThreadFor(sat());
    expect(found?.key).toBe("sun1");
    expect(await pointer("sat1")).toBe("sun1");
    expect(discord.postMessage).toHaveBeenCalledWith(
      "1500000000000000700",
      mergedNotice("1500000000000000800"),
    );
  });

  it("only re-points keys that already share one thread", async () => {
    useCalendar(sat(), sun());
    seedThread("sat1", "700", { createdAt: 100 });
    seedThread("sun1", "700", { createdAt: 200 });
    await ensureThreadFor(sat());
    expect(await pointer("sun1")).toBe("sat1");
    expect(discord.postMessage).not.toHaveBeenCalled();
    expect(discord.archiveThread).not.toHaveBeenCalled();
  });
});

/* --- R6.5: sweep -------------------------------------------------------------- */

describe("sweepDayGroups", () => {
  it("merges groups nobody touched and refreshes them", async () => {
    useCalendar(sat(), sun());
    seedThread("sat1", "700", { createdAt: 100 });
    seedThread("sun1", "800", { createdAt: 200 });
    expect(await sweepDayGroups([sat(), sun()], NOW)).toBe(1);
    expect(await pointer("sun1")).toBe("sat1");
    expect(refresh.requestThreadRefresh).toHaveBeenCalledWith("sat1");
  });

  it("does nothing for groups that already share one thread", async () => {
    const url = `https://discord.com/channels/${GUILD}/700`;
    const linked = (e: GoogleEvent) =>
      ({ ...e, extendedProperties: { private: { discordThreadUrl: url } } }) as GoogleEvent;
    seedThread("sat1", "700", { days: ["sat1", "sun1"] });
    kv.set("discord-thread-group:sun1", "sat1");
    expect(await sweepDayGroups([linked(sat()), linked(sun())], NOW)).toBe(0);
    expect(refresh.requestThreadRefresh).not.toHaveBeenCalled();
  });

  it("leaves groups without a thread for the first RSVP, and respects the limit", async () => {
    expect(await sweepDayGroups([sat(), sun()], NOW)).toBe(0);
    const groups = ["a", "b", "c"].flatMap((name, i) => {
      const start = `2027-0${i + 2}-06T09:00:00-05:00`;
      const next = `2027-0${i + 2}-07T09:00:00-05:00`;
      seedThread(`${name}1`, `${i}1`);
      seedThread(`${name}2`, `${i}2`);
      return [day(`${name}1`, `${name} (Sat)`, start), day(`${name}2`, `${name} (Sun)`, next)];
    });
    useCalendar(...groups);
    expect(await sweepDayGroups(groups, NOW, 2)).toBe(2);
  });
});

/* --- R4.3: leaving ----------------------------------------------------------- */

describe("leaveSeriesThread", () => {
  const status = (email: string, responseStatus: string) => ({ email, responseStatus });

  it("keeps a member going on another day, and removes them once nothing is left", async () => {
    links.set("a@x.com", "u1");
    seedThread("sat1", "700", { days: ["sat1", "sun1"] });
    kv.set("discord-thread-group:sun1", "sat1");
    useCalendar(
      { ...sat(), attendees: [status("a@x.com", "accepted")] } as GoogleEvent,
      { ...sun(), attendees: [] } as GoogleEvent,
    );
    expect(await leaveSeriesThread("sun1", "a@x.com")).toBe("kept");

    calendar.get("sat1")!.attendees = [status("a@x.com", "declined")];
    expect(await leaveSeriesThread("sun1", "a@x.com")).toBe("removed");
    expect(discord.removeThreadMember).toHaveBeenCalledWith("700", "u1");
    expect(memberStore.removeMemberSeries).toHaveBeenCalledWith("a@x.com", "sat1");
  });
});
