/**
 * PRD 024, R4.5: renaming a member on their upcoming RSVPs by removing and
 * re-adding them, both silent (phase 0, probe 2).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GoogleAttendee, GoogleEvent } from "../src/lib/member-calendar/server/google-api";

const cal = vi.hoisted(() => ({
  events: new Map<string, GoogleEvent>(),
  patches: [] as { id: string; emails: string[]; sendUpdates: string }[],
  /** Re-add attempts that fail before one succeeds; -1 always fails. */
  failReadds: 0,
  failRemove: false,
}));

vi.mock("../src/lib/member-calendar/server/env", () => ({
  memberEnv: { calendarId: () => "gbva@group.calendar.google.com" },
}));
const recordRenameRepair = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../src/lib/member-calendar/server/rename-repair", () => ({ recordRenameRepair }));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  withSyncLock: <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock("../src/lib/member-calendar/server/google-api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/member-calendar/server/google-api")>();
  return {
    ...actual,
    listCalendarEvents: async () => [...cal.events.values()],
    getCalendarEvent: async (_c: string, id: string) => structuredClone(cal.events.get(id) ?? null),
    patchEventAttendees: async (
      _c: string,
      id: string,
      _etag: string,
      attendees: GoogleAttendee[],
      sendUpdates: string,
    ) => {
      const event = cal.events.get(id)!;
      const adding = attendees.length > (event.attendees?.length ?? 0);
      if (!adding && cal.failRemove) throw new actual.GoogleApiError(500, "boom");
      if (adding && cal.failReadds !== 0) {
        if (cal.failReadds > 0) cal.failReadds--;
        throw new actual.GoogleApiError(500, "boom");
      }
      cal.patches.push({ id, emails: attendees.map((a) => a.email ?? ""), sendUpdates });
      event.attendees = attendees;
      event.etag = `${event.etag}+`;
      return structuredClone(event);
    },
  };
});

import { renameOnUpcomingEvents } from "../src/lib/member-calendar/server/profile-rename";

function event(id: string, attendees: GoogleAttendee[]): GoogleEvent {
  return { id, etag: "e1", status: "confirmed", attendees } as GoogleEvent;
}

const egon = (name = "Egon Spengler"): GoogleAttendee => ({
  email: "egon@gmail.com",
  displayName: name,
  responseStatus: "tentative",
  comment: "bringing the trap",
  additionalGuests: 1,
});
const ray: GoogleAttendee = {
  email: "ray@gmail.com",
  displayName: "Ray",
  responseStatus: "accepted",
};

beforeEach(() => {
  cal.events.clear();
  cal.patches.length = 0;
  cal.failReadds = 0;
  cal.failRemove = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("renameOnUpcomingEvents (R4.5)", () => {
  it("removes then re-adds the member, silently, keeping everything but the name", async () => {
    cal.events.set("a", event("a", [ray, egon()]));
    const outcome = await renameOnUpcomingEvents("Egon@Gmail.com", "Dr. Egon");
    expect(outcome).toEqual({ renamed: ["a"], removed: [], failed: [] });
    expect(cal.patches).toEqual([
      { id: "a", emails: ["ray@gmail.com"], sendUpdates: "none" },
      { id: "a", emails: ["ray@gmail.com", "egon@gmail.com"], sendUpdates: "none" },
    ]);
    expect(cal.events.get("a")!.attendees![1]).toEqual({ ...egon(), displayName: "Dr. Egon" });
  });

  it("skips events without the member, or already renamed", async () => {
    cal.events.set("a", event("a", [ray]));
    cal.events.set("b", event("b", [egon("Dr. Egon")]));
    expect((await renameOnUpcomingEvents("egon@gmail.com", "Dr. Egon")).renamed).toEqual([]);
    expect(cal.patches).toEqual([]);
  });

  it("renames when the member is the only guest", async () => {
    cal.events.set("a", event("a", [egon()]));
    await renameOnUpcomingEvents("egon@gmail.com", "Dr. Egon");
    expect(cal.patches.map((p) => p.emails)).toEqual([[], ["egon@gmail.com"]]);
  });

  it("retries putting the member back", async () => {
    cal.events.set("a", event("a", [egon()]));
    cal.failReadds = 2;
    expect((await renameOnUpcomingEvents("egon@gmail.com", "Dr. Egon")).renamed).toEqual(["a"]);
  });

  it("records an event the member was left off, for the cron to repair", async () => {
    recordRenameRepair.mockClear();
    cal.events.set("a", event("a", [ray, egon()]));
    cal.failReadds = -1;
    const outcome = await renameOnUpcomingEvents("egon@gmail.com", "Dr. Egon");
    expect(outcome.removed).toEqual(["a"]);
    expect(recordRenameRepair).toHaveBeenCalledWith({
      email: "egon@gmail.com",
      eventId: "a",
      attendee: egon("Dr. Egon"),
      lastError: expect.any(String),
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("The daily cron will add them back"),
      expect.anything(),
    );
  });

  it("says to add them back by hand when it can't record the repair", async () => {
    recordRenameRepair.mockResolvedValueOnce(false);
    cal.events.set("a", event("a", [ray, egon()]));
    cal.failReadds = -1;
    await renameOnUpcomingEvents("egon@gmail.com", "Dr. Egon");
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Add them back with status tentative"),
      expect.anything(),
    );
  });

  it("a failed removal leaves the member on the event", async () => {
    cal.events.set("a", event("a", [egon()]));
    cal.failRemove = true;
    const outcome = await renameOnUpcomingEvents("egon@gmail.com", "Dr. Egon");
    expect(outcome.failed).toEqual(["a"]);
    expect(cal.events.get("a")!.attendees).toEqual([egon()]);
  });

  it("does nothing for an empty name", async () => {
    cal.events.set("a", event("a", [egon()]));
    expect(await renameOnUpcomingEvents("egon@gmail.com", "  ")).toEqual({
      renamed: [],
      removed: [],
      failed: [],
    });
  });
});
