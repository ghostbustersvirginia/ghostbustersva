/**
 * PRD 024, R4.5: the daily repair for members a rename left off an event.
 * Neon is an in-memory PGlite database; Google Calendar is a fake.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleAttendee, GoogleEvent } from "../src/lib/member-calendar/server/google-api";

const CAL = "gbva@group.calendar.google.com";
const cal = vi.hoisted(() => ({
  events: new Map<string, GoogleEvent>(),
  patches: [] as { id: string; attendees: GoogleAttendee[]; sendUpdates: string }[],
  fail: false,
}));
vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: { calendarId: () => CAL },
}));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  withSyncLock: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock("../src/lib/member-calendar/server/google-api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/member-calendar/server/google-api")>();
  return {
    ...actual,
    getCalendarEvent: async (_c: string, id: string) => structuredClone(cal.events.get(id) ?? null),
    patchEventAttendees: async (
      _c: string,
      id: string,
      _etag: string,
      attendees: GoogleAttendee[],
      sendUpdates: string,
    ) => {
      if (cal.fail) throw new actual.GoogleApiError(500, "boom");
      cal.patches.push({ id, attendees, sendUpdates });
      cal.events.get(id)!.attendees = attendees;
      return structuredClone(cal.events.get(id)!);
    },
  };
});

import { memberRenameRepairs } from "../src/lib/db/schema";
import { ensureProfile, updateProfile } from "../src/lib/db/profiles";
import {
  recordRenameRepair,
  repairRenames,
  REPAIR_MAX_ATTEMPTS,
} from "../src/lib/member-calendar/server/rename-repair";
import { createTestDb, type TestDb } from "./helpers/test-db";

const NOW = Date.parse("2026-12-27T17:00:00Z");
const ray: GoogleAttendee = { email: "ray@gmail.com", responseStatus: "accepted" };
const egon: GoogleAttendee = {
  email: "egon@gmail.com",
  displayName: "Dr. Egon",
  responseStatus: "tentative",
  comment: "Bringing the trap",
};

function event(id: string, over: Partial<GoogleEvent> = {}): GoogleEvent {
  return {
    id,
    etag: "e1",
    status: "confirmed",
    start: { dateTime: "2027-01-05T18:00:00Z" },
    end: { dateTime: "2027-01-05T20:00:00Z" },
    attendees: [ray],
    ...over,
  } as GoogleEvent;
}

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  cal.events.clear();
  cal.patches.length = 0;
  cal.fail = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  await pg.close();
  vi.restoreAllMocks();
});

const rows = () => pg.db.select().from(memberRenameRepairs);
const record = (eventId = "a") =>
  recordRenameRepair({ email: "Egon@Gmail.com", eventId, attendee: egon, lastError: "boom" });

describe("recording a repair", () => {
  it("one open repair per member and event", async () => {
    expect(await record()).toBe(true);
    expect(await record()).toBe(true);
    expect(await rows()).toMatchObject([
      { memberEmail: "egon@gmail.com", eventId: "a", attempts: 0, resolvedAt: null },
    ]);
  });

  it("false when it can't be recorded", async () => {
    await pg.db.execute("drop table member_rename_repairs");
    expect(await record()).toBe(false);
  });
});

describe("repairRenames (R4.5)", () => {
  it("puts the member back silently, with their answer and comment", async () => {
    cal.events.set("a", event("a"));
    await record();
    expect(await repairRenames(NOW)).toEqual({ readded: 1, resolved: 0, failed: 0, gaveUp: 0 });
    expect(cal.patches).toEqual([{ id: "a", attendees: [ray, egon], sendUpdates: "none" }]);
    expect((await rows())[0]).toMatchObject({ outcome: "readded" });
    expect((await rows())[0].resolvedAt).not.toBeNull();
    // Done: the next pass has nothing to do.
    expect((await repairRenames(NOW)).readded).toBe(0);
  });

  it("uses the member's current name", async () => {
    await ensureProfile(pg.db, { email: "egon@gmail.com", googleName: "Egon Spengler" });
    await updateProfile(pg.db, "egon@gmail.com", { displayName: "Egon S." });
    cal.events.set("a", event("a"));
    await record();
    await repairRenames(NOW);
    expect(cal.patches[0].attendees[1]).toEqual({ ...egon, displayName: "Egon S." });
  });

  it("closes a repair the member no longer needs", async () => {
    cal.events.set(
      "back",
      event("back", { attendees: [ray, { ...egon, responseStatus: "declined" }] }),
    );
    cal.events.set("cancelled", event("cancelled", { status: "cancelled" }));
    cal.events.set("past", event("past", { end: { dateTime: "2026-12-20T20:00:00Z" } }));
    for (const id of ["back", "cancelled", "past", "deleted"]) await record(id);

    expect(await repairRenames(NOW)).toEqual({ readded: 0, resolved: 4, failed: 0, gaveUp: 0 });
    expect(cal.patches).toEqual([]);
    const outcomes = Object.fromEntries((await rows()).map((r) => [r.eventId, r.outcome]));
    expect(outcomes).toEqual({
      back: "already_back",
      cancelled: "gone",
      past: "past",
      deleted: "gone",
    });
  });

  it("tries daily, then gives up and says what to do", async () => {
    cal.events.set("a", event("a"));
    cal.fail = true;
    await record();
    for (let day = 1; day < REPAIR_MAX_ATTEMPTS; day++) {
      expect((await repairRenames(NOW)).failed).toBe(1);
    }
    expect((await rows())[0]).toMatchObject({ attempts: REPAIR_MAX_ATTEMPTS - 1, outcome: null });
    expect((await repairRenames(NOW)).gaveUp).toBe(1);
    expect((await rows())[0]).toMatchObject({
      outcome: "gave_up",
      lastError: "Google API error 500: boom",
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Add them back with status tentative"),
    );
  });
});
