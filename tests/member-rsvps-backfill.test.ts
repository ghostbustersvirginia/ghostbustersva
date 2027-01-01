/**
 * The one-time RSVP record backfill from Google Calendar guest lists
 * (PRD 024, R6). Neon is PGlite; Google and Redis are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";

vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: {
    calendarId: () => "cal@group.calendar.google.com",
    groupAddresses: () => ["members@example.org"],
  },
}));
const kv = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/member-calendar/server/store", () => ({
  getRedis: () => ({
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: unknown, opts?: { nx?: boolean }) => {
      if (opts?.nx && kv.has(key)) return null;
      kv.set(key, value);
      return "OK";
    },
    del: async (key: string) => (kv.delete(key) ? 1 : 0),
  }),
}));
const google = vi.hoisted(() => ({ events: [] as GoogleEvent[], calls: 0 }));
vi.mock("../src/lib/member-calendar/server/google-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/google-api")>()),
  // The real list returns events overlapping [timeMin, timeMax).
  listCalendarEvents: async (_cal: string, timeMin: string, timeMax: string) => {
    google.calls++;
    const [from, to] = [Date.parse(timeMin), Date.parse(timeMax)];
    return google.events.filter((e) => {
      const start = Date.parse(e.start!.dateTime!);
      const end = Date.parse(e.end!.dateTime!);
      return end > from && start < to;
    });
  },
}));

import { asc } from "drizzle-orm";
import { memberRsvps } from "../src/lib/db/schema";
import { upsertMemberRsvps } from "../src/lib/db/member-rsvps";
import {
  BACKFILL_MARKER,
  backfillMemberRsvps,
} from "../src/lib/member-calendar/server/rsvp-backfill";
import { rsvpEventFacts } from "../src/lib/member-calendar/server/rsvp-record";
import { createTestDb, type TestDb } from "./helpers/test-db";

const NOW = Date.parse("2027-01-02T12:00:00Z");
const DAY = 86_400_000;

function event(id: string, startDays: number, attendees: GoogleEvent["attendees"], hours = 2) {
  const start = NOW + startDays * DAY;
  return {
    id,
    status: "confirmed",
    summary: `NoVA - ${id}`,
    start: { dateTime: new Date(start).toISOString() },
    end: { dateTime: new Date(start + hours * 3_600_000).toISOString() },
    attendees,
  } as GoogleEvent;
}

const rows = async (pg: TestDb) =>
  (
    await pg.db
      .select()
      .from(memberRsvps)
      .orderBy(asc(memberRsvps.eventId), asc(memberRsvps.memberEmail))
  ).map((r) => `${r.eventId} ${r.memberEmail} ${r.status} ${r.source} ${r.eventTitle}`);

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  kv.clear();
  google.events = [];
  google.calls = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await pg.close();
  vi.restoreAllMocks();
});

describe("backfillMemberRsvps", () => {
  it("records every guest's answer, past and upcoming, but not the calendar or group", async () => {
    google.events = [
      event("past", -40, [
        { email: "Ann@Example.com", responseStatus: "accepted" },
        { email: "bo@example.com", responseStatus: "declined" },
        { email: "cal@group.calendar.google.com", responseStatus: "accepted" },
        { email: "members@example.org", responseStatus: "needsAction" },
        { email: "room@resource.example.com", resource: true, responseStatus: "accepted" },
      ]),
      event("soon", 10, [
        { email: "ann@example.com", responseStatus: "tentative" },
        { email: "cy@example.com" },
      ]),
      event("too-old", -400, [{ email: "ann@example.com", responseStatus: "accepted" }]),
    ];
    expect(await backfillMemberRsvps(NOW)).toEqual({ events: 2, guests: 4, added: 4 });
    expect(await rows(pg)).toEqual([
      "past ann@example.com yes google past",
      "past bo@example.com no google past",
      "soon ann@example.com maybe google soon",
      "soon cy@example.com none google soon",
    ]);
  });

  it("leaves rows the site already recorded alone", async () => {
    const soon = event("soon", 10, [
      { email: "ann@example.com", responseStatus: "accepted" },
      { email: "bo@example.com", responseStatus: "accepted" },
    ]);
    google.events = [soon];
    // Ann changed to No on the site after the guest list was read.
    await upsertMemberRsvps(pg.db, [
      { event: rsvpEventFacts(soon)!, email: "ann@example.com", status: "no", source: "site" },
    ]);
    expect(await backfillMemberRsvps(NOW)).toMatchObject({ added: 1 });
    expect(await rows(pg)).toEqual([
      "soon ann@example.com no site soon",
      "soon bo@example.com yes google soon",
    ]);
  });

  it("counts an event listed in two chunks once", async () => {
    // Over the boundary of the first 60-day chunk.
    google.events = [
      event("long", -305.1, [{ email: "ann@example.com", responseStatus: "accepted" }], 72),
    ];
    expect(await backfillMemberRsvps(NOW)).toEqual({ events: 1, guests: 1, added: 1 });
  });

  it("runs once", async () => {
    google.events = [event("past", -5, [{ email: "ann@example.com", responseStatus: "accepted" }])];
    await backfillMemberRsvps(NOW);
    expect(kv.get(BACKFILL_MARKER)).toMatchObject({ added: 1 });
    const calls = google.calls;
    expect(await backfillMemberRsvps(NOW)).toEqual({ skipped: "done" });
    expect(google.calls).toBe(calls);
  });

  it("one run at a time, and a failed run can run again", async () => {
    kv.set("member-rsvps-backfill-lock", "1");
    expect(await backfillMemberRsvps(NOW)).toEqual({ skipped: "busy" });
    kv.clear();
    google.events = [{ ...event("bad", -5, []), start: undefined } as unknown as GoogleEvent];
    await expect(backfillMemberRsvps(NOW)).rejects.toThrow();
    expect(kv.has(BACKFILL_MARKER)).toBe(false);
    expect(kv.has("member-rsvps-backfill-lock")).toBe(false);
  });
});
