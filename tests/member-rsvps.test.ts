/**
 * PRD 024 phase 3: the RSVP record (R6). Neon is an in-memory PGlite database;
 * Google Calendar and Redis are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";

const CAL = "c_test@group.calendar.google.com";
const google = vi.hoisted(() => ({
  listCalendarEvents: vi.fn(),
  getCalendarEvent: vi.fn(),
}));
vi.mock("../src/lib/member-calendar/server/google-api", () => google);
const snapshots = vi.hoisted(() => new Map<string, Map<string, string>>());
vi.mock("../src/lib/member-calendar/server/store", () => ({
  withSyncLock: <T>(fn: () => Promise<T>) => fn(),
  getSnapshots: async () => snapshots,
  getMemberNames: async () => new Map(),
  writeSnapshots: async () => {},
  appendLateChanges: async () => {},
  getStoredChannel: async () => null,
  setStoredChannel: async () => {},
}));
vi.mock("../src/lib/member-calendar/server/discord-sync", () => ({
  jobsForEvent: () => [],
  scheduleDiscordSync: () => {},
}));
vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: {
    calendarId: () => CAL,
    groupAddresses: () => [],
    lateChangeWindowMinutes: () => 120,
  },
}));

import { asc } from "drizzle-orm";
import { memberRsvps } from "../src/lib/db/schema";
import {
  checkVanishedEvents,
  recordRsvps,
  refreshSeenEvents,
  rsvpEventFacts,
} from "../src/lib/member-calendar/server/rsvp-record";
import { syncRecentEvents } from "../src/lib/member-calendar/server/sync-service";
import { createTestDb, type TestDb } from "./helpers/test-db";

const DAY = 86_400_000;
const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString();

function event(id: string, over: Partial<GoogleEvent> = {}): GoogleEvent {
  return {
    id,
    status: "confirmed",
    summary: "NoVA - Ecto Wash",
    organizer: { email: CAL },
    start: { dateTime: iso(3) },
    end: { dateTime: iso(3.1) },
    attendees: [],
    ...over,
  } as GoogleEvent;
}

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  snapshots.clear();
  google.listCalendarEvents.mockReset();
  google.getCalendarEvent.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await pg.close();
  vi.restoreAllMocks();
});

const rows = () =>
  pg.db.select().from(memberRsvps).orderBy(asc(memberRsvps.eventId), asc(memberRsvps.memberEmail));

describe("rsvpEventFacts", () => {
  it("keeps the title without its chapter prefix, and the times", () => {
    const facts = rsvpEventFacts(event("e1", { start: { dateTime: "2027-03-06T18:00:00-05:00" } }));
    expect(facts).toMatchObject({
      eventId: "e1",
      title: "Ecto Wash",
      start: new Date("2027-03-06T23:00:00Z"),
      dayGroupTitle: null,
    });
  });

  it("puts an all-day event at midnight Eastern, in summer too", () => {
    const facts = rsvpEventFacts(
      event("e1", { start: { date: "2027-07-10" }, end: { date: "2027-07-11" } }),
    );
    expect(facts?.start.toISOString()).toBe("2027-07-10T04:00:00.000Z");
    expect(facts?.end.toISOString()).toBe("2027-07-11T04:00:00.000Z");
  });

  it("names the day group of a multi-day event (PRD 017)", () => {
    const facts = rsvpEventFacts(event("e1", { summary: "Totally Rad (Saturday)" }));
    expect(facts?.dayGroupTitle).toBe("totally rad");
  });

  it("is null without a start", () => {
    expect(rsvpEventFacts(event("e1", { start: {} }))).toBeNull();
  });
});

describe("recordRsvps (R6.2)", () => {
  it("upserts one row per member per event, mapping statuses", async () => {
    const e = event("e1");
    await recordRsvps(
      [
        { event: e, email: "Egon@Gmail.com", status: "accepted" },
        { event: e, email: "ray@gmail.com", status: "needsAction" },
      ],
      "site",
    );
    await recordRsvps([{ event: e, email: "egon@gmail.com", status: "removed" }], "google");
    expect(await rows()).toMatchObject([
      {
        memberEmail: "egon@gmail.com",
        status: "removed",
        source: "google",
        eventTitle: "Ecto Wash",
      },
      { memberEmail: "ray@gmail.com", status: "none", source: "site" },
    ]);
  });

  it("takes the last of two changes to the same row in one call", async () => {
    const e = event("e1");
    await recordRsvps(
      [
        { event: e, email: "egon@gmail.com", status: "accepted" },
        { event: e, email: "egon@gmail.com", status: "tentative" },
      ],
      "google",
    );
    expect(await rows()).toMatchObject([{ status: "maybe" }]);
  });

  it("logs and carries on when the database fails (R6.4)", async () => {
    await pg.db.execute("drop table member_rsvps");
    await expect(
      recordRsvps([{ event: event("e1"), email: "egon@gmail.com", status: "accepted" }], "site"),
    ).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });
});

describe("keeping events current (R6.3)", () => {
  beforeEach(async () => {
    await recordRsvps(
      [
        { event: event("e1"), email: "egon@gmail.com", status: "accepted" },
        { event: event("e2"), email: "egon@gmail.com", status: "tentative" },
      ],
      "site",
    );
  });

  it("updates a changed title and time, leaving the status", async () => {
    const moved = event("e1", { summary: "NoVA - Ecto Wash II", start: { dateTime: iso(5) } });
    await refreshSeenEvents([moved, event("e2")]);
    const [e1, e2] = await rows();
    expect(e1).toMatchObject({ eventTitle: "Ecto Wash II", status: "yes" });
    expect(e1.eventStart.toISOString()).toBe(new Date(moved.start!.dateTime!).toISOString());
    expect(e2.eventTitle).toBe("Ecto Wash");
  });

  it("marks a deleted or cancelled event cancelled, and keeps its rows", async () => {
    google.getCalendarEvent.mockImplementation(async (_c: string, id: string) =>
      id === "e1" ? null : event(id, { status: "cancelled" }),
    );
    await checkVanishedEvents(
      CAL,
      new Set(),
      new Date(Date.now() - 30 * DAY),
      new Date(Date.now() + 120 * DAY),
    );
    expect((await rows()).map((r) => r.cancelled)).toEqual([true, true]);
    expect(google.getCalendarEvent).toHaveBeenCalledWith(CAL, "e1", { includeCancelled: true });
  });

  it("updates an event that moved out of the window", async () => {
    google.getCalendarEvent.mockImplementation(async (_c: string, id: string) =>
      event(id, { start: { dateTime: iso(200) }, end: { dateTime: iso(200.1) } }),
    );
    await checkVanishedEvents(
      CAL,
      new Set(["e2"]),
      new Date(Date.now() - 30 * DAY),
      new Date(Date.now() + 120 * DAY),
    );
    const [e1, e2] = await rows();
    expect(e1.cancelled).toBe(false);
    expect(e1.eventStart.getTime()).toBeGreaterThan(Date.now() + 199 * DAY);
    expect(e2.eventStart.getTime()).toBeLessThan(Date.now() + 10 * DAY);
    expect(google.getCalendarEvent).toHaveBeenCalledTimes(1);
  });

  it("un-cancels an event that's back", async () => {
    google.getCalendarEvent.mockResolvedValue(null);
    await checkVanishedEvents(
      CAL,
      new Set(["e2"]),
      new Date(Date.now() - 30 * DAY),
      new Date(Date.now() + 120 * DAY),
    );
    await refreshSeenEvents([event("e1")]);
    expect((await rows())[0].cancelled).toBe(false);
  });
});

describe("the sync records RSVPs made in Google (R6.2)", () => {
  it("writes changed statuses with source google, and leaves unchanged ones", async () => {
    const e1 = event("e1", {
      attendees: [
        { email: "egon@gmail.com", responseStatus: "accepted" },
        { email: "ray@gmail.com", responseStatus: "declined" },
      ],
    });
    // Ray's No was already known; Egon's Yes is new.
    snapshots.set("e1", new Map([["ray@gmail.com", "declined"]]));
    google.listCalendarEvents.mockResolvedValue([e1]);
    google.getCalendarEvent.mockResolvedValue(null);

    await syncRecentEvents();

    expect(await rows()).toMatchObject([
      { eventId: "e1", memberEmail: "egon@gmail.com", status: "yes", source: "google" },
    ]);
  });

  it("marks a recorded event the sync no longer sees as cancelled", async () => {
    await recordRsvps(
      [{ event: event("gone"), email: "egon@gmail.com", status: "accepted" }],
      "site",
    );
    google.listCalendarEvents.mockResolvedValue([]);
    google.getCalendarEvent.mockResolvedValue(null);
    await syncRecentEvents();
    expect((await rows())[0]).toMatchObject({ eventId: "gone", cancelled: true });
  });
});
