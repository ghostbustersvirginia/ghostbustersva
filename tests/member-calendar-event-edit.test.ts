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
  uploads: [] as { folderId: string; name: string; mimeType: string; size: number }[],
  shared: [] as string[],
  trashed: [] as string[],
  failShare: false,
}));
const store = vi.hoisted(() => ({
  fingerprints: [] as string[],
  audit: [] as unknown[],
  lockDepth: 0,
  writesInsideLock: 0,
}));

vi.mock("../src/lib/member-calendar/server/env", () => ({
  memberEnv: {
    // No public calendar: no copies (PRD 023).
    publicEventsCalendarId: () => null,
    calendarId: () => CAL,
    eventImagesFolderId: () => "folder-1",
    groupAddresses: () => ["all-members@ghostbustersva.com", "officers@ghostbustersva.com"],
    delegatedUser: () => "calendar-automation@ghostbustersva.com",
    siteOrigin: () => "https://ghostbustersva.com",
    officersEmail: () => "officers@ghostbustersva.com",
  },
}));

const board = vi.hoisted(() => ({
  enabled: true,
  refreshes: 0,
  fail: false,
  waited: [] as Promise<unknown>[],
}));
vi.mock("@vercel/functions", () => ({
  waitUntil: (promise: Promise<unknown>) => board.waited.push(promise),
}));
vi.mock("../src/lib/member-calendar/server/discord-calendar-board", () => ({
  calendarBoardEnabled: () => board.enabled,
  refreshCalendarBoard: async () => {
    board.refreshes++;
    if (board.fail) throw new Error("discord down");
    return { created: 0, edited: 3, unchanged: 0, events: 5 };
  },
}));

const mail = vi.hoisted(() => ({
  sent: [] as { to: string; replyTo: string; subject: string; html: string }[],
  fail: 0,
  throws: false,
}));
vi.mock("../src/lib/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/email")>()),
  sendPersonalEmails: async (messages: typeof mail.sent) => {
    if (mail.throws) throw new Error("resend down");
    mail.sent.push(...messages.slice(mail.fail));
    return { sent: messages.length - mail.fail, failed: mail.fail };
  },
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
    uploadDriveFile: async (
      folderId: string,
      name: string,
      mimeType: string,
      bytes: Uint8Array,
    ) => {
      google.uploads.push({ folderId, name, mimeType, size: bytes.length });
      const id = `file-${google.uploads.length}`;
      return { id, name, mimeType, webViewLink: `https://drive.google.com/file/d/${id}/view` };
    },
    shareDriveFileWithLink: async (fileId: string) => {
      if (google.failShare) throw new actual.GoogleApiError(403, "sharing off");
      google.shared.push(fileId);
    },
    trashDriveFile: async (fileId: string) => {
      google.trashed.push(fileId);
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
  google.uploads.length = 0;
  google.shared.length = 0;
  google.trashed.length = 0;
  google.failShare = false;
  mail.sent.length = 0;
  board.enabled = true;
  board.refreshes = 0;
  board.fail = false;
  board.waited.length = 0;
  mail.fail = 0;
  mail.throws = false;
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

describe("applyEventEdit with an image (R4.8, R4.9)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const FLYER = {
    fileId: "pdf",
    fileUrl: "https://drive/pdf",
    title: "Flyer.pdf",
    mimeType: "application/pdf",
  };
  const OLD_HERO = {
    fileId: "old",
    fileUrl: "https://drive/old",
    title: "Old.jpg",
    mimeType: "image/jpeg",
  };

  const setImage = (from: string | null) =>
    applyEventEdit({
      request: {
        eventId: "e1",
        scope: "single",
        notify: false,
        changes: { image: { from, to: "set" } },
      },
      editor: { email: "officer@gmail.com" },
      image: { bytes: PNG, mimeType: "image/png" },
    });

  it("uploads, shares by link, and puts the new image first with other attachments kept", async () => {
    seed({ attachments: [FLYER] });
    const outcome = await setImage(null);
    expect(google.uploads).toEqual([
      {
        folderId: "folder-1",
        name: "2027-01-03 RVA - Picnic.png",
        mimeType: "image/png",
        size: 10,
      },
    ]);
    expect(google.shared).toEqual(["file-1"]);
    expect(google.patches[0].body.attachments).toEqual([
      {
        fileUrl: "https://drive.google.com/file/d/file-1/view",
        title: "2027-01-03 RVA - Picnic.png",
        mimeType: "image/png",
      },
      { fileUrl: "https://drive/pdf", title: "Flyer.pdf", mimeType: "application/pdf" },
    ]);
    expect(outcome.imageSharing).toBe("shared");
    expect(google.trashed).toEqual([]);
    expect(store.audit).toEqual([expect.objectContaining({ fields: ["image"] })]);
  });

  it("replaces the previous hero and leaves its Drive file alone", async () => {
    const { heroImageVersion } = await import("../src/lib/member-calendar/server/logic");
    seed({ attachments: [OLD_HERO, FLYER] });
    await setImage(heroImageVersion(OLD_HERO));
    const titles = (google.patches[0].body.attachments as { title: string }[]).map((a) => a.title);
    expect(titles).toEqual(["2027-01-03 RVA - Picnic.png", "Flyer.pdf"]);
    expect(google.trashed).toEqual([]);
  });

  it("still saves when link sharing fails, and says so", async () => {
    seed();
    google.failShare = true;
    const outcome = await setImage(null);
    expect(outcome.imageSharing).toBe("failed");
    expect(google.patches).toHaveLength(1);
  });

  it("trashes the upload when the save fails", async () => {
    seed();
    google.failPatch.push(500);
    await expect(setImage(null)).rejects.toMatchObject({ status: 500 });
    expect(google.trashed).toEqual(["file-1"]);
  });

  it("trashes the upload on a conflict: someone else changed the image", async () => {
    seed({ attachments: [OLD_HERO] });
    await expect(setImage(null)).rejects.toBeInstanceOf(EditConflictError);
    expect(google.patches).toEqual([]);
    expect(google.trashed).toEqual(["file-1"]);
  });

  it("removes the hero and keeps the other attachments", async () => {
    const { heroImageVersion } = await import("../src/lib/member-calendar/server/logic");
    seed({ attachments: [OLD_HERO, FLYER] });
    const outcome = await edit({
      changes: { image: { from: heroImageVersion(OLD_HERO), to: "remove" } },
    });
    expect(google.uploads).toEqual([]);
    expect(google.patches[0].body.attachments).toEqual([
      { fileUrl: "https://drive/pdf", title: "Flyer.pdf", mimeType: "application/pdf" },
    ]);
    expect(outcome.imageSharing).toBe("not-needed");
  });

  it("refuses a set without the image part", async () => {
    seed();
    await expect(edit({ changes: { image: { from: null, to: "set" } } })).rejects.toThrow(
      /Choose an image/,
    );
  });
});

describe("applyEventEdit with notify (R6)", () => {
  const LOCATION = { location: { from: "Maymont", to: "Byrd Park" } };
  const notifyEdit = (request: Partial<EventEditRequest> = {}) =>
    applyEventEdit({
      request: { eventId: "e1", scope: "single", notify: true, changes: LOCATION, ...request },
      editor: { email: "officer@gmail.com" },
    });

  it("doesn't email on a plain save", async () => {
    seed();
    const outcome = await edit({ changes: LOCATION });
    expect(outcome.notified).toBeNull();
    expect(mail.sent).toEqual([]);
  });

  it("emails Yes and Maybe once each after saving, with a link and the officers as reply-to", async () => {
    seed({
      attendees: [
        { email: "officer@gmail.com", responseStatus: "accepted" },
        { email: "maybe@gmail.com", responseStatus: "tentative" },
        { email: "no@gmail.com", responseStatus: "declined" },
        { email: "all-members@ghostbustersva.com", responseStatus: "needsAction" },
      ],
    });
    const outcome = await notifyEdit();
    expect(google.patches).toHaveLength(1);
    expect(outcome.notified).toEqual({ sent: 2, failed: 0 });
    expect(mail.sent.map((m) => m.to)).toEqual(["maybe@gmail.com", "officer@gmail.com"]);
    expect(mail.sent[0]).toMatchObject({
      replyTo: "officers@ghostbustersva.com",
      subject: "Event updated: Picnic",
    });
    expect(mail.sent[0].html).toContain("Where: Maymont → Byrd Park");
    expect(mail.sent[0].html).toContain("/members/calendar?event=e1");
    expect(store.audit).toEqual([expect.objectContaining({ notified: true })]);
  });

  it("emails everyone going on the series' coming events for a series save", async () => {
    seed({ id: "m", recurrence: ["RRULE:FREQ=WEEKLY"], attendees: [] });
    seed({
      id: "m_1",
      recurringEventId: "m",
      attendees: [{ email: "a@gmail.com", responseStatus: "accepted" }],
    });
    seed({
      id: "m_2",
      recurringEventId: "m",
      attendees: [{ email: "b@gmail.com", responseStatus: "tentative" }],
    });
    const outcome = await notifyEdit({ eventId: "m_1", scope: "series" });
    expect(outcome.notified).toEqual({ sent: 2, failed: 0 });
    expect(mail.sent.map((m) => m.to)).toEqual(["a@gmail.com", "b@gmail.com"]);
  });

  it("still saves when some emails fail, and counts them", async () => {
    seed();
    mail.fail = 1;
    const outcome = await notifyEdit();
    expect(google.patches).toHaveLength(1);
    expect(outcome.notified).toEqual({ sent: 1, failed: 1 });
  });

  it("still saves when sending fails outright, and says so", async () => {
    seed();
    mail.throws = true;
    const outcome = await notifyEdit();
    expect(google.patches).toHaveLength(1);
    expect(outcome.notified).toEqual({ sent: 0, failed: 0, error: true });
  });
});

describe("refreshing #events-calendar after a save (R7.2)", () => {
  it("refreshes after the response when the title or time changed", async () => {
    seed();
    await edit({ changes: { title: { from: "RVA - Picnic", to: "RVA - Cookout" } } });
    await Promise.all(board.waited);
    expect(board.refreshes).toBe(1);
  });

  it("doesn't refresh for a location, description or image change", async () => {
    seed();
    await edit({ changes: { location: { from: "Maymont", to: "Byrd Park" } } });
    expect(board.waited).toEqual([]);
  });

  it("doesn't refresh when the board isn't set up", async () => {
    seed();
    board.enabled = false;
    await edit({ changes: { when: MOVE } });
    expect(board.waited).toEqual([]);
  });

  it("logs a failed refresh without failing the save", async () => {
    seed();
    board.fail = true;
    const outcome = await edit({ changes: { when: MOVE } });
    await Promise.all(board.waited);
    expect(outcome.event.id).toBe("e1");
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("calendar board refresh"),
      expect.any(Error),
    );
  });
});
