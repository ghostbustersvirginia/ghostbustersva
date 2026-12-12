import { beforeEach, describe, expect, it, vi } from "vitest";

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
  escapeMarkdown,
  formatTime,
  refreshCalendarBoard,
  renderBoard,
  renderRow,
  sectionRows,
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

describe("rows", () => {
  it("formats timed, all-day and multi-day events in Eastern", () => {
    expect(formatTime(timed("a", "2026-12-20T00:00:00Z", 2))).toBe("7:00 PM–9:00 PM");
    expect(formatTime(timed("b", "2026-12-20T03:00:00Z", 4))).toBe("10:00 PM, through Sun, Dec 20");
    expect(
      formatTime({ id: "c", start: { date: "2026-12-20" }, end: { date: "2026-12-21" } }),
    ).toBe("All day");
    expect(
      formatTime({ id: "d", start: { date: "2026-12-19" }, end: { date: "2026-12-21" } }),
    ).toBe("All day, through Sun, Dec 20");
  });

  it("escapes Markdown in titles", () => {
    expect(escapeMarkdown("  [Ecto] *Night*\n_run_ ")).toBe("\\[Ecto\\] \\*Night\\* \\_run\\_");
  });

  it("links the title and the thread, and notes series dates", () => {
    const event = timed("ev1", "2026-12-20T00:00:00Z", 2, { summary: "Toy Drive" });
    expect(renderRow({ event, dates: 4 }, "https://discord.com/channels/1/2")).toBe(
      "**Sat, Dec 19** · 7:00 PM–9:00 PM · " +
        "[Toy Drive](https://ghostbustersva.com/members/calendar?event=ev1) · " +
        "[💬 Discussion](https://discord.com/channels/1/2) · 🔁 4 dates",
    );
    expect(renderRow({ event }, null)).not.toContain("Discussion");
  });
});

/* --- Embeds --------------------------------------------------------------- */

describe("renderBoard", () => {
  it("renders three embeds, with a placeholder for empty sections", () => {
    const sections = renderBoard([timed("a", "2026-12-20T00:00:00Z")], new Map(), NOW);
    expect(sections).toHaveLength(3);
    expect(sections[0].embed.title).toBe("📅 Next month · Dec 12 – Jan 12, 2027");
    expect(sections[0].events).toBe(1);
    expect(sections[1].embed.description).toBe("_Nothing scheduled yet._");
    expect(sections.map((s) => s.text)).toEqual([
      "# 📅 [GBVA Member Calendar](<https://ghostbustersva.com/members/calendar>)",
      "",
      "",
    ]);
    expect(sections[0].embed.timestamp).toBe(new Date(NOW).toISOString());
  });

  it("hashes without the timestamp", () => {
    const events = [timed("a", "2026-12-20T00:00:00Z")];
    const a = renderBoard(events, new Map(), NOW);
    const b = renderBoard(events, new Map(), NOW + 60_000);
    expect(a[0].hash).toBe(b[0].hash);
  });

  it("cuts rows that don't fit and points to the calendar", () => {
    const events = Array.from({ length: 60 }, (_, i) =>
      timed(`event${i}`, new Date(NOW + DAY + i * 3600e3).toISOString(), 1, {
        summary: `A fairly long event title number ${i} for testing`,
      }),
    );
    const [first] = renderBoard(events, new Map(), NOW);
    const description = first.embed.description ?? "";
    expect(description.length).toBeLessThanOrEqual(4096);
    expect(description).toMatch(/…and \d+ more on the \[member calendar\]/);
    expect(first.events).toBe(60);
  });
});

/* --- Publishing ----------------------------------------------------------- */

describe("refreshCalendarBoard", () => {
  const events = [
    timed("a", "2026-12-20T00:00:00Z"),
    timed("b", "2027-03-01T00:00:00Z", 2, { recurringEventId: "s" }),
  ];

  const record = () => JSON.parse(db.get("discord-calendar-board") ?? "null");

  it("posts three messages the first time and records them", async () => {
    google.listCalendarEvents.mockResolvedValue(events);
    const result = await refreshCalendarBoard(NOW);
    expect(result).toEqual({ created: 3, edited: 0, unchanged: 0, events: 2 });
    expect(discord.postEmbeds).toHaveBeenCalledTimes(3);
    expect(discord.postEmbeds.mock.calls[0][2]).toContain("[GBVA Member Calendar]");
    expect(discord.postEmbeds.mock.calls[1][2]).toBe("");
    expect(record().channelId).toBe("333");
    expect(record().messages.map((m: { id: string }) => m.id)).toEqual(["100", "101", "102"]);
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
    expect(record().messages.map((m: { id: string }) => m.id)).toEqual(["103", "104", "105"]);
  });

  it("starts over when the channel changed, leaving the old channel alone", async () => {
    google.listCalendarEvents.mockResolvedValue(events);
    await refreshCalendarBoard(NOW);
    env.channel = "444";
    const result = await refreshCalendarBoard(NOW);
    expect(result.created).toBe(3);
    expect(discord.deleteMessage).not.toHaveBeenCalled();
    expect(record().channelId).toBe("444");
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
    expect(second.description).toContain("[💬 Discussion](https://discord.com/channels/1/9)");
  });
});
