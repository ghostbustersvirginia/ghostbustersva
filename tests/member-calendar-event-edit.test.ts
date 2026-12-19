/** PRD 018: the event edit service (R4, R5) and its route. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const CAL = "gbva-events@group.calendar.google.com";

const google = vi.hoisted(() => ({
  events: new Map<string, Record<string, unknown>>(),
  patches: [] as { id: string; etag: string; body: Record<string, unknown> }[],
  attendeePatches: [] as { id: string; etag: string; attendees: unknown[] }[],
  /** Status codes to throw on the next PATCH calls, in order. */
  failPatch: [] as number[],
  failAttendees: [] as number[],
  /** Runs after each event PATCH, like Google clearing RSVPs on a time move. */
  afterPatch: null as null | ((event: Record<string, unknown>) => void),
  etag: 1,
}));
const store = vi.hoisted(() => ({
  fingerprints: [] as string[],
  audit: [] as unknown[],
  lockDepth: 0,
  writesInsideLock: 0,
}));

vi.mock("../src/lib/member-calendar/server/env", () => ({
  memberEnv: { calendarId: () => CAL },
}));

vi.mock("../src/lib/member-calendar/server/google-api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/member-calendar/server/google-api")>();
  const clone = <T>(value: T): T => structuredClone(value);
  const bump = (event: Record<string, unknown>) => {
    event.etag = `"${++google.etag}"`;
  };
  return {
    ...actual,
    getCalendarEvent: async (_cal: string, id: string) => clone(google.events.get(id) ?? null),
    listEventInstances: async (_cal: string, masterId: string) =>
      [...google.events.values()].filter((e) => e.recurringEventId === masterId).map(clone),
    patchEvent: async (_cal: string, id: string, etag: string, body: Record<string, unknown>) => {
      if (store.lockDepth > 0) store.writesInsideLock++;
      const status = google.failPatch.shift();
      if (status) throw new actual.GoogleApiError(status, "fail");
      const event = google.events.get(id)!;
      if (event.etag !== etag) throw new actual.GoogleApiError(412, "stale");
      google.patches.push({ id, etag, body });
      Object.assign(event, body);
      bump(event);
      google.afterPatch?.(event);
      return clone(event);
    },
    patchEventAttendees: async (_cal: string, id: string, etag: string, attendees: unknown[]) => {
      if (store.lockDepth > 0) store.writesInsideLock++;
      const status = google.failAttendees.shift();
      if (status) throw new actual.GoogleApiError(status, "fail");
      const event = google.events.get(id)!;
      if (event.etag !== etag) throw new actual.GoogleApiError(412, "stale");
      google.attendeePatches.push({ id, etag, attendees });
      event.attendees = attendees;
      bump(event);
      return clone(event);
    },
  };
});

vi.mock("../src/lib/member-calendar/server/store", () => ({
  withSyncLock: async (fn: () => Promise<unknown>) => {
    store.lockDepth++;
    try {
      return await fn();
    } finally {
      store.lockDepth--;
    }
  },
  saveFingerprint: async (eventId: string, email: string) => {
    store.fingerprints.push(`${eventId}:${email}`);
  },
  appendEventEdit: async (entry: unknown) => {
    store.audit.push(entry);
  },
}));

import {
  applyEventEdit,
  EditConflictError,
  EventNotEditableError,
} from "../src/lib/member-calendar/server/event-edit-service";
import type { EventEditRequest } from "../src/lib/member-calendar/types";

const MOVE = {
  from: { allDay: false as const, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
  to: { allDay: false as const, start: "2027-01-04T17:00", end: "2027-01-04T19:00" },
};

function seed(overrides: Record<string, unknown> = {}) {
  const event = {
    id: "e1",
    etag: '"1"',
    summary: "RVA - Picnic",
    location: "Maymont",
    organizer: { email: CAL },
    start: { dateTime: "2027-01-03T18:00:00-05:00", timeZone: "America/New_York" },
    end: { dateTime: "2027-01-03T20:00:00-05:00", timeZone: "America/New_York" },
    attendees: [
      { email: "officer@gmail.com", responseStatus: "accepted" },
      { email: "maybe@gmail.com", responseStatus: "tentative" },
    ],
    ...overrides,
  };
  google.events.set(event.id as string, event);
  return event;
}

/** What Google does when the time moves: every response cleared. */
function clearResponsesOnMove(event: Record<string, unknown>) {
  if (!("start" in (google.patches.at(-1)?.body ?? {}))) return;
  event.attendees = (event.attendees as { responseStatus: string }[]).map((a) => ({
    ...a,
    responseStatus: "needsAction",
  }));
}

const edit = (request: Partial<EventEditRequest>) =>
  applyEventEdit({
    request: { eventId: "e1", scope: "single", notify: false, changes: {}, ...request },
    editor: { email: "Officer@gmail.com" },
  });

beforeEach(() => {
  google.events.clear();
  google.patches.length = 0;
  google.attendeePatches.length = 0;
  google.failPatch.length = 0;
  google.failAttendees.length = 0;
  google.afterPatch = null;
  google.etag = 1;
  store.fingerprints.length = 0;
  store.audit.length = 0;
  store.writesInsideLock = 0;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("applyEventEdit", () => {
  it("patches only the changed fields, updates the editor's fingerprint and audits", async () => {
    seed();
    const outcome = await edit({ changes: { location: { from: "Maymont", to: "Byrd Park" } } });
    expect(google.patches).toEqual([{ id: "e1", etag: '"1"', body: { location: "Byrd Park" } }]);
    expect(outcome).toMatchObject({ rsvpRestore: "not-needed", replacedOverrides: 0 });
    expect(outcome.event.location).toBe("Byrd Park");
    expect(store.fingerprints).toEqual(["e1:officer@gmail.com"]);
    expect(store.audit).toEqual([expect.objectContaining({ eventId: "e1", fields: ["location"] })]);
  });

  it("puts back the RSVPs Google cleared on a time move, inside the sync lock", async () => {
    seed();
    google.afterPatch = clearResponsesOnMove;
    const outcome = await edit({ changes: { when: MOVE } });
    expect(outcome.rsvpRestore).toBe("restored");
    expect(google.events.get("e1")!.attendees).toEqual([
      { email: "officer@gmail.com", responseStatus: "accepted" },
      { email: "maybe@gmail.com", responseStatus: "tentative" },
    ]);
    expect(google.patches[0].body).not.toHaveProperty("attendees");
    expect(store.writesInsideLock).toBe(2);
  });

  it("keeps an answer given between the move and the restore", async () => {
    seed();
    google.afterPatch = clearResponsesOnMove;
    // The restore's first try finds the event changed: the Maybe guest said No.
    google.failAttendees.push(412);
    const original = google.events.get("e1")!;
    const realAfter = google.afterPatch;
    google.afterPatch = (event) => {
      realAfter(event);
      (event.attendees as { email: string; responseStatus: string }[])[1].responseStatus =
        "declined";
    };
    const outcome = await edit({ changes: { when: MOVE } });
    expect(outcome.rsvpRestore).toBe("restored");
    expect(original.attendees).toEqual([
      { email: "officer@gmail.com", responseStatus: "accepted" },
      { email: "maybe@gmail.com", responseStatus: "declined" },
    ]);
  });

  it("reports a restore that keeps failing, without failing the save", async () => {
    seed();
    google.afterPatch = clearResponsesOnMove;
    google.failAttendees.push(500);
    const outcome = await edit({ changes: { when: MOVE } });
    expect(outcome.rsvpRestore).toBe("failed");
    expect(google.patches).toHaveLength(1);
  });

  it("retries on 412 when an RSVP landed, but not when the edited field changed", async () => {
    seed();
    google.failPatch.push(412);
    await edit({ changes: { location: { from: "Maymont", to: "Byrd Park" } } });
    expect(google.patches).toHaveLength(1);

    seed({ location: "Somewhere new" });
    await expect(
      edit({ changes: { location: { from: "Maymont", to: "Byrd Park" } } }),
    ).rejects.toMatchObject({ fields: ["location"] });
    await expect(
      edit({ changes: { location: { from: "Maymont", to: "x" } } }),
    ).rejects.toBeInstanceOf(EditConflictError);
  });

  it("gives up after 3 conflicting ETags", async () => {
    seed();
    google.failPatch.push(412, 412, 412);
    await expect(
      edit({ changes: { location: { from: "Maymont", to: "x" } } }),
    ).rejects.toMatchObject({
      status: 412,
    });
  });

  it("refuses events from personal calendars", async () => {
    seed({ organizer: { email: "someone@gmail.com" } });
    await expect(
      edit({ changes: { location: { from: "Maymont", to: "x" } } }),
    ).rejects.toBeInstanceOf(EventNotEditableError);
    expect(google.patches).toEqual([]);
  });

  it("saves a series edit to the master and counts replaced overrides", async () => {
    seed({ id: "m", recurrence: ["RRULE:FREQ=WEEKLY"] });
    seed({ id: "m_1", recurringEventId: "m" });
    seed({ id: "m_2", recurringEventId: "m", location: "Own venue" });
    const outcome = await applyEventEdit({
      request: {
        eventId: "m_1",
        scope: "series",
        notify: false,
        changes: { location: { from: "Maymont", to: "Byrd Park" } },
      },
      editor: { email: "officer@gmail.com" },
    });
    expect(google.patches.map((p) => p.id)).toEqual(["m"]);
    expect(outcome.replacedOverrides).toBe(1);
    expect(outcome.event.id).toBe("m_1");
  });

  it("refuses a series save on a one-off event", async () => {
    seed();
    await expect(
      edit({ scope: "series", changes: { location: { from: "Maymont", to: "x" } } }),
    ).rejects.toThrow(/isn't part of a series/);
  });
});
