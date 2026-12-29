/**
 * Photo upload links in event threads (PRD 021): a line in the summary for
 * one-off and multi-day events, and a message after each event ends.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";

const env = vi.hoisted(() => ({ discord: true, photos: true }));
vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: {
    discordEnabled: () => env.discord,
    photosEnabled: () => env.photos,
    calendarId: () => "cal@group.calendar.google.com",
    siteOrigin: () => "https://ghostbustersva.com",
  },
}));
const redisData = vi.hoisted(() => new Map<string, string>());
vi.mock("../src/lib/member-calendar/server/store", () => ({
  getRedis: () => ({
    set: async (key: string, value: string, opts?: { nx?: boolean }) => {
      if (opts?.nx && redisData.has(key)) return null;
      redisData.set(key, value);
      return "OK";
    },
    del: async (key: string) => (redisData.delete(key) ? 1 : 0),
  }),
}));
const google = vi.hoisted(() => ({ listCalendarEvents: vi.fn() }));
vi.mock("../src/lib/member-calendar/server/google-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/google-api")>()),
  listCalendarEvents: google.listCalendarEvents,
}));
const discord = vi.hoisted(() => ({ postMessage: vi.fn() }));
vi.mock("../src/lib/member-calendar/server/discord", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/discord")>()),
  postMessage: discord.postMessage,
}));
const threads = vi.hoisted(() => ({ byKey: new Map<string, string>() }));
vi.mock("../src/lib/member-calendar/server/discord-threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/discord-threads")>()),
  getThreadRecordsFollowing: async (keys: string[]) =>
    new Map(
      keys
        .filter((k) => threads.byKey.has(k))
        .map((k) => [k, { key: k, record: { threadId: threads.byKey.get(k)! } }]),
    ),
}));

import { renderSummary } from "../src/lib/member-calendar/server/discord-summary";
import {
  endedInWindow,
  photoPromptMessage,
  postPhotoPrompts,
} from "../src/lib/member-calendar/server/discord-photo-prompts";

const NOW = Date.parse("2026-12-21T10:00:00Z");
const HOUR = 3_600_000;
const iso = (offsetHours: number) => new Date(NOW + offsetHours * HOUR).toISOString();
const counts = { yes: 2, maybe: 0, no: 0 };

function event(id: string, over: Partial<GoogleEvent> = {}): GoogleEvent {
  return {
    id,
    status: "confirmed",
    summary: "NoVA - Ecto Wash",
    start: { dateTime: iso(-10) },
    end: { dateTime: iso(-8) },
    ...over,
  } as GoogleEvent;
}

const UPLOAD = (id: string) => `https://ghostbustersva.com/members/photos?event=${id}`;

describe("the summary's photo line", () => {
  it("links a one-off event's upload page under the calendar link", () => {
    const { content } = renderSummary(
      { kind: "one-off", event: event("e1", { start: { dateTime: iso(5) } }), counts },
      NOW,
      { photos: true },
    );
    const lines = content.split("\n");
    const at = lines.findIndex((l) => l.startsWith("🔗"));
    expect(lines[at + 1]).toBe(`📸 Share your photos: ${UPLOAD("e1")}`);
  });

  it("is left out when photos aren't set up, or the event is cancelled", () => {
    const input = { kind: "one-off" as const, event: event("e1"), counts };
    expect(renderSummary(input, NOW).content).not.toContain("📸");
    expect(
      renderSummary({ ...input, cancelled: true }, NOW, { photos: true }).content,
    ).not.toContain("📸");
  });

  it("links a multi-day event's day in progress or next", () => {
    const sat = event("sat", { start: { dateTime: iso(-30) }, end: { dateTime: iso(-20) } });
    const sun = event("sun", { start: { dateTime: iso(-2) }, end: { dateTime: iso(6) } });
    const { content } = renderSummary(
      {
        kind: "multi-day",
        title: "Totally Rad",
        days: [
          { event: sat, counts, cancelled: false },
          { event: sun, counts, cancelled: false },
        ],
      },
      NOW,
      { photos: true },
    );
    expect(content).toContain(`📸 Share your photos: ${UPLOAD("sun")}`);
  });

  it("isn't in a series summary: each date gets its own message", () => {
    const { content } = renderSummary(
      {
        kind: "series",
        master: event("s"),
        upcoming: [{ event: event("s_1", { start: { dateTime: iso(30) } }), counts }],
      },
      NOW,
      { photos: true },
    );
    expect(content).not.toContain("📸");
  });

  it("goes first when the message is too long", () => {
    const { content } = renderSummary(
      {
        kind: "one-off",
        event: event("e1", { location: "x".repeat(1900) }),
        counts,
      },
      NOW,
      { photos: true },
    );
    expect(content).not.toContain("📸");
    expect(content.length).toBeLessThanOrEqual(2000);
  });
});

describe("the message after an event", () => {
  beforeEach(() => {
    env.discord = true;
    env.photos = true;
    redisData.clear();
    threads.byKey.clear();
    google.listCalendarEvents.mockReset();
    discord.postMessage.mockReset();
    discord.postMessage.mockResolvedValue({ id: "m" });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("thanks members and links that date's upload page", () => {
    expect(photoPromptMessage(event("e1"))).toBe(
      `📸 Thanks for coming to **NoVA - Ecto Wash** (Sun, Dec 20)! Share your photos in the club album: ${UPLOAD("e1")}`,
    );
  });

  it("covers events that ended in the last day, not ones still going or cancelled", () => {
    const ended = endedInWindow(
      [
        event("yesterday"),
        event("long-ago", { end: { dateTime: iso(-30) } }),
        event("going", { end: { dateTime: iso(1) } }),
        event("cancelled", { status: "cancelled" }),
        event("all-day", { start: { date: "2026-12-20" }, end: { date: "2026-12-21" } }),
      ],
      NOW,
    );
    expect(ended.map((e) => e.id)).toEqual(["yesterday", "all-day"]);
  });

  it("posts in each event's thread once, series dates in the series thread", async () => {
    google.listCalendarEvents.mockResolvedValue([
      event("e1"),
      event("s_20261220", { recurringEventId: "s" }),
      event("no-thread"),
    ]);
    threads.byKey.set("e1", "thread-1");
    threads.byKey.set("s", "thread-s");

    expect(await postPhotoPrompts(NOW)).toEqual({ posted: 2, skipped: 1, failed: 0 });
    expect(discord.postMessage.mock.calls.map((c) => c[0])).toEqual(["thread-1", "thread-s"]);
    expect(discord.postMessage.mock.calls[1][1]).toContain(UPLOAD("s_20261220"));

    // A second run the same day posts nothing.
    expect(await postPhotoPrompts(NOW)).toEqual({ posted: 0, skipped: 3, failed: 0 });
    expect(discord.postMessage).toHaveBeenCalledTimes(2);
  });

  it("a failed post is tried again on the next run", async () => {
    google.listCalendarEvents.mockResolvedValue([event("e1")]);
    threads.byKey.set("e1", "thread-1");
    discord.postMessage.mockRejectedValueOnce(new Error("Discord down"));
    expect(await postPhotoPrompts(NOW)).toEqual({ posted: 0, skipped: 0, failed: 1 });
    expect(await postPhotoPrompts(NOW)).toEqual({ posted: 1, skipped: 0, failed: 0 });
  });

  it("does nothing when Discord or photos aren't set up", async () => {
    env.photos = false;
    expect(await postPhotoPrompts(NOW)).toEqual({ posted: 0, skipped: 0, failed: 0 });
    env.photos = true;
    env.discord = false;
    expect(await postPhotoPrompts(NOW)).toEqual({ posted: 0, skipped: 0, failed: 0 });
    expect(google.listCalendarEvents).not.toHaveBeenCalled();
  });
});
