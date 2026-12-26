import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectBoard } from "../src/lib/db/discord-threads";
import { createTestDb, type TestDb } from "./helpers/test-db";

/* --- Fakes ---------------------------------------------------------------- */

const db = vi.hoisted(() => new Map<string, string>());
const fakeRedis = vi.hoisted(() => ({
  get: async (key: string) => db.get(key) ?? null,
  mget: async (...keys: string[]) => keys.map((k) => db.get(k) ?? null),
  set: async (key: string, value: string) => {
    db.set(key, value);
    return "OK";
  },
  del: async (key: string) => (db.delete(key) ? 1 : 0),
}));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  getRedis: () => fakeRedis,
  withLock: (_key: string, fn: () => Promise<unknown>) => fn(),
}));

const env = vi.hoisted(() => ({ channel: "333" as string | undefined }));
vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: {
    calendarId: () => "cal@group.calendar.google.com",
    siteOrigin: () => "https://ghostbustersva.com",
    discordBotToken: () => "token",
    discordCalendarChannelId: () => env.channel,
  },
}));

const google = vi.hoisted(() => ({ listCalendarEvents: vi.fn() }));
vi.mock("../src/lib/member-calendar/server/google-api", () => google);

const discord = vi.hoisted(() => ({
  postEmbeds: vi.fn(),
  editEmbeds: vi.fn(),
  getMessage: vi.fn(),
  deleteMessage: vi.fn(),
}));
vi.mock("../src/lib/member-calendar/server/discord", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/member-calendar/server/discord")>();
  return { ...actual, ...discord };
});

import { DiscordApiError } from "../src/lib/member-calendar/server/discord";
import {
  addMonths,
  CalendarBoardDisabledError,
  COLUMNS,
  escapeMarkdown,
  formatDateCell,
  formatEventCell,
  formatTime,
  packWeeks,
  refreshCalendarBoard,
  renderBoard,
  sectionRows,
  weekOf,
} from "../src/lib/member-calendar/server/discord-calendar-board";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";

/* --- Helpers -------------------------------------------------------------- */

// Sat, Dec 12, 2026, 9:00 AM Eastern.
const NOW = Date.parse("2026-12-12T14:00:00Z");
const DAY = 864e5;

function timed(id: string, startIso: string, hours = 2, extra: Partial<GoogleEvent> = {}) {
  const start = Date.parse(startIso);
  return {
    id,
    summary: `Event ${id}`,
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + hours * 3600e3).toISOString() },
    ...extra,
  } as GoogleEvent;
}

const gone = () => new DiscordApiError(404, 10008, "Unknown Message");

// Thread records, pointers and the board record live in Neon (PRD 022, R5).
let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
});
afterEach(async () => {
  await pg.close();
});

beforeEach(() => {
  db.clear();
  env.channel = "333";
  vi.clearAllMocks();
  let n = 100;
  discord.postEmbeds.mockImplementation(async () => ({ id: String(n++), channel_id: "333" }));
  discord.editEmbeds.mockResolvedValue({ id: "x", channel_id: "333" });
  discord.getMessage.mockResolvedValue({ id: "x", channel_id: "333" });
  discord.deleteMessage.mockResolvedValue(undefined);
});

/* --- Sections ------------------------------------------------------------- */

describe("addMonths", () => {
  it("clamps to the end of shorter months", () => {
    expect(new Date(addMonths(Date.parse("2027-01-31T12:00:00Z"), 1)).toISOString()).toBe(
      "2027-02-28T12:00:00.000Z",
    );
    expect(new Date(addMonths(NOW, 12)).toISOString()).toBe("2027-12-12T14:00:00.000Z");
  });
});

describe("sectionRows", () => {
  it("sorts events into the three sections by start, soonest first", () => {
    const events = [
      timed("later", "2027-03-01T23:00:00Z"),
      timed("soon", "2026-12-20T23:00:00Z"),
      timed("far", "2027-09-01T23:00:00Z"),
      timed("sooner", "2026-12-15T23:00:00Z"),
      timed("beyond", "2028-01-01T23:00:00Z"),
    ];
    const ids = sectionRows(events, NOW).map((rows) => rows.map((r) => r.event.id));
    expect(ids).toEqual([["sooner", "soon"], ["later"], ["far"]]);
  });

  it("keeps events in progress in the first section and drops ended ones", () => {
    const events = [
      timed("ongoing", new Date(NOW - 3600e3).toISOString(), 3),
      timed("ended", new Date(NOW - 3 * 3600e3).toISOString(), 1),
    ];
    expect(sectionRows(events, NOW)[0].map((r) => r.event.id)).toEqual(["ongoing"]);
  });

  it("uses the section boundary: one month out starts section 2", () => {
    const boundary = new Date(addMonths(NOW, 1)).toISOString();
    const [first, second] = sectionRows([timed("edge", boundary)], NOW);
    expect(first).toEqual([]);
    expect(second.map((r) => r.event.id)).toEqual(["edge"]);
  });

  it("lists every series date in section 1 but collapses series later", () => {
    const weekly = (id: string, iso: string) => timed(id, iso, 1, { recurringEventId: "s1" });
    const events = [
      weekly("s1_a", "2026-12-15T00:00:00Z"),
      weekly("s1_b", "2026-12-22T00:00:00Z"),
      weekly("s1_c", "2027-02-02T00:00:00Z"),
      weekly("s1_d", "2027-02-09T00:00:00Z"),
      weekly("s1_e", "2027-02-16T00:00:00Z"),
      timed("one-off", "2027-02-10T00:00:00Z"),
    ];
    const [first, second] = sectionRows(events, NOW);
    expect(first.map((r) => r.event.id)).toEqual(["s1_a", "s1_b"]);
    expect(second.map((r) => [r.event.id, r.dates])).toEqual([
      ["s1_c", 3],
      ["one-off", undefined],
    ]);
  });
});

/* --- Rows ----------------------------------------------------------------- */

describe("cells", () => {
  it("formats the date as day, month and weekday, in Eastern", () => {
    // 7 PM Eastern on Sat, Dec 19.
    expect(formatDateCell(timed("a", "2026-12-20T00:00:00Z"))).toBe("**19** · _Dec_ · Sat");
    expect(formatDateCell({ id: "b", start: { date: "2026-12-13" } })).toBe("**13** · _Dec_ · Sun");
  });

  it("formats timed, all-day and multi-day events", () => {
    expect(formatTime(timed("a", "2026-12-20T17:00:00Z", 4))).toBe("12:00-4:00 PM");
    expect(formatTime(timed("b", "2026-12-20T16:00:00Z", 2))).toBe("11:00 AM-1:00 PM");
    expect(formatTime(timed("c", "2026-12-20T03:00:00Z", 4))).toBe("10:00 PM → Sun, Dec 20");
    expect(
      formatTime({ id: "d", start: { date: "2026-12-20" }, end: { date: "2026-12-21" } }),
    ).toBe("All day");
    expect(
      formatTime({ id: "e", start: { date: "2026-12-19" }, end: { date: "2026-12-21" } }),
    ).toBe("All day → Sun, Dec 20");
  });

  it("escapes Markdown in titles", () => {
    expect(escapeMarkdown("  [Ecto] *Night*\n_run_ ")).toBe("\\[Ecto\\] \\*Night\\* \\_run\\_");
  });

  it("links the title and the thread, and notes series dates", () => {
    const event = timed("ev1", "2026-12-20T00:00:00Z", 2, { summary: "Toy Drive" });
    expect(formatEventCell({ event, dates: 4 }, "https://discord.com/channels/1/2")).toBe(
      "[Toy Drive 🔗](https://ghostbustersva.com/members/calendar?event=ev1) " +
        "[💬](https://discord.com/channels/1/2) · 🔁 4 dates",
    );
    expect(formatEventCell({ event }, null)).not.toContain("💬");
  });

  it("keeps long titles inside a field", () => {
    const event = timed("ev1", "2026-12-20T00:00:00Z", 2, { summary: "x".repeat(2000) });
    expect(formatEventCell({ event }, null).length).toBeLessThanOrEqual(1024);
  });
});

/* --- Weeks ---------------------------------------------------------------- */

describe("weeks", () => {
  it("starts weeks on Sunday", () => {
    expect(weekOf(timed("a", "2026-12-20T00:00:00Z"))).toBe("2026-12-13"); // Sat Dec 19
    expect(weekOf({ id: "b", start: { date: "2026-12-20" } })).toBe("2026-12-20"); // Sun
  });

  const cells = (weeks: string[]) => weeks.map((week) => ({ week }));
  const sizes = (groups: { cells: unknown[]; continued: boolean }[]) =>
    groups.map((g) => [g.cells.length, g.continued]);

  it("keeps whole weeks together and breaks between them", () => {
    const input = cells([...Array(3).fill("w1"), ...Array(4).fill("w2"), ...Array(3).fill("w3")]);
    expect(sizes(packWeeks(input))).toEqual([
      [7, false],
      [3, false],
    ]);
  });

  it("splits a week only when it alone is too long", () => {
    const input = cells([...Array(2).fill("w1"), ...Array(10).fill("w2")]);
    expect(sizes(packWeeks(input))).toEqual([
      [2, false],
      [8, false],
      [2, true],
    ]);
  });
});

/* --- Embeds --------------------------------------------------------------- */

describe("renderBoard", () => {
  it("lays rows out as three inline fields, with headers on the first row", () => {
    const events = [timed("a", "2026-12-20T00:00:00Z"), timed("b", "2026-12-21T00:00:00Z")];
    const [first] = renderBoard(events, new Map(), NOW);
    expect(first.embeds).toHaveLength(1);
    const fields = first.embeds[0].fields ?? [];
    expect(fields).toHaveLength(6);
    expect(fields.every((f) => f.inline)).toBe(true);
    expect(fields.slice(0, 3).map((f) => f.name)).toEqual([...COLUMNS]);
    expect(fields.slice(3).map((f) => f.name)).toEqual(["​", "​", "​"]);
    expect(fields[0].value).toBe("**19** · _Dec_ · Sat");
  });

  it("renders three messages, with a placeholder for empty sections", () => {
    const sections = renderBoard([timed("a", "2026-12-20T00:00:00Z")], new Map(), NOW);
    expect(sections).toHaveLength(3);
    expect(sections[0].embeds[0].title).toBe("📅 Next month · Dec 12 – Jan 12, 2027");
    expect(sections[0].events).toBe(1);
    expect(sections[1].embeds[0].description).toBe("_Nothing scheduled yet._");
    expect(sections.map((s) => s.text)).toEqual([
      "# 📅 [GBVA Member Calendar](<https://ghostbustersva.com/members/calendar>)",
      "",
      "",
    ]);
    expect(sections[0].embeds[0].timestamp).toBe(new Date(NOW).toISOString());
  });

  it("splits a long section into week embeds, footer on the last", () => {
    // 2 events a day for 3 weeks from Sun, Dec 13.
    const events = Array.from({ length: 21 * 2 }, (_, i) =>
      timed(
        `e${i}`,
        new Date(Date.parse("2026-12-13T17:00:00Z") + i * 12 * 3600e3).toISOString(),
        1,
      ),
    );
    const [first] = renderBoard(events, new Map(), NOW);
    const titles = first.embeds.map((e) => e.title);
    expect(titles[0]).toMatch(/^📅 Next month/);
    expect(titles[1]).toBe("Week of Dec 13 (cont.)");
    expect(first.embeds.every((e) => (e.fields?.length ?? 0) <= 24)).toBe(true);
    expect(first.embeds.slice(0, -1).every((e) => !e.footer && !e.timestamp)).toBe(true);
    expect(first.embeds.at(-1)?.footer?.text).toContain("Times are Eastern");
  });

  it("hashes without the timestamp", () => {
    const events = [timed("a", "2026-12-20T00:00:00Z")];
    const a = renderBoard(events, new Map(), NOW);
    const b = renderBoard(events, new Map(), NOW + 60_000);
    expect(a[0].hash).toBe(b[0].hash);
  });

  it("stays within Discord's per-message limits and points to the calendar", () => {
    const events = Array.from({ length: 120 }, (_, i) =>
      timed(`event${i}`, new Date(NOW + DAY + i * 5 * 3600e3).toISOString(), 1, {
        summary: `A fairly long event title number ${i} for testing`,
      }),
    );
    const [first] = renderBoard(
      events,
      new Map(
        events.map((e) => [
          e.id,
          "https://discord.com/channels/998292963127988284/1578607086181290134",
        ]),
      ),
      NOW,
    );
    expect(first.embeds.length).toBeLessThanOrEqual(10);
    const chars = first.embeds.reduce(
      (sum, e) =>
        sum +
        (e.title?.length ?? 0) +
        (e.description?.length ?? 0) +
        (e.footer?.text.length ?? 0) +
        (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0),
      0,
    );
    expect(chars).toBeLessThanOrEqual(6000);
    expect(first.embeds.at(-1)?.description).toMatch(/…and \d+ more on the \[member calendar\]/);
    expect(first.events).toBe(120);
  });
});

/* --- Publishing ----------------------------------------------------------- */

describe("refreshCalendarBoard", () => {
  const events = [
    timed("a", "2026-12-20T00:00:00Z"),
    timed("b", "2027-03-01T00:00:00Z", 2, { recurringEventId: "s" }),
  ];

  const record = async () => (await selectBoard(pg.db))!;

  it("posts three messages the first time and records them", async () => {
    google.listCalendarEvents.mockResolvedValue(events);
    const result = await refreshCalendarBoard(NOW);
    expect(result).toEqual({ created: 3, edited: 0, unchanged: 0, events: 2 });
    expect(discord.postEmbeds).toHaveBeenCalledTimes(3);
    expect(discord.postEmbeds.mock.calls[0][2]).toContain("[GBVA Member Calendar]");
    expect(discord.postEmbeds.mock.calls[1][2]).toBe("");
    expect((await record()).channelId).toBe("333");
    expect((await record()).messages.map((m: { id: string }) => m.id)).toEqual([
      "100",
      "101",
      "102",
    ]);
  });

  it("edits only the messages that changed", async () => {
    google.listCalendarEvents.mockResolvedValue(events);
    await refreshCalendarBoard(NOW);
    google.listCalendarEvents.mockResolvedValue([...events, timed("c", "2026-12-24T00:00:00Z")]);
    const result = await refreshCalendarBoard(NOW);
    expect(result).toEqual({ created: 0, edited: 1, unchanged: 2, events: 3 });
    expect(discord.editEmbeds).toHaveBeenCalledWith(
      "333",
      "100",
      expect.any(Array),
      expect.stringContaining("[GBVA Member Calendar]"),
    );
    expect(discord.getMessage).toHaveBeenCalledTimes(2);
    expect(discord.postEmbeds).toHaveBeenCalledTimes(3);
  });

  it("reposts all three in order when one was deleted", async () => {
    google.listCalendarEvents.mockResolvedValue(events);
    await refreshCalendarBoard(NOW);
    discord.getMessage.mockRejectedValueOnce(gone());
    const result = await refreshCalendarBoard(NOW);
    expect(result.created).toBe(3);
    expect(discord.deleteMessage.mock.calls.map((c) => c[1])).toEqual(["100", "101", "102"]);
    expect((await record()).messages.map((m: { id: string }) => m.id)).toEqual([
      "103",
      "104",
      "105",
    ]);
  });

  it("starts over when the channel changed, leaving the old channel alone", async () => {
    google.listCalendarEvents.mockResolvedValue(events);
    await refreshCalendarBoard(NOW);
    env.channel = "444";
    const result = await refreshCalendarBoard(NOW);
    expect(result.created).toBe(3);
    expect(discord.deleteMessage).not.toHaveBeenCalled();
    expect((await record()).channelId).toBe("444");
  });

  it("refuses when the channel isn't configured", async () => {
    env.channel = undefined;
    await expect(refreshCalendarBoard(NOW)).rejects.toBeInstanceOf(CalendarBoardDisabledError);
    expect(google.listCalendarEvents).not.toHaveBeenCalled();
  });

  it("uses the Redis thread record when the event has no link of its own", async () => {
    db.set(
      "discord-thread:s",
      JSON.stringify({ threadId: "9", url: "https://discord.com/channels/1/9", createdAt: 0 }),
    );
    google.listCalendarEvents.mockResolvedValue(events);
    await refreshCalendarBoard(NOW);
    const second = discord.postEmbeds.mock.calls[1][1][0];
    expect(second.fields[2].value).toContain("[💬](https://discord.com/channels/1/9)");
  });
});
