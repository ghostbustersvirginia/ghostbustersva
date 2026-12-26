/** PRD 019: adding events. The request parser, the insert body and the create service. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const CAL = "gbva-events@group.calendar.google.com";
const ID = "0123456789abcdef0123456789abcdef";

const google = vi.hoisted(() => ({
  events: new Map<string, Record<string, unknown>>(),
  inserts: [] as { body: Record<string, unknown>; supportsAttachments: boolean }[],
  /** Status to throw on the next insert. */
  failInsert: 0,
  /** Skip this many inserts before `failInsert` applies. */
  failAfter: 0,
  uploads: [] as { folderId: string; name: string; mimeType: string }[],
  shared: [] as string[],
  trashed: [] as string[],
  failShare: false,
}));
const store = vi.hoisted(() => ({ audit: [] as unknown[] }));
const board = vi.hoisted(() => ({ enabled: true, refreshes: 0 }));
const env = vi.hoisted(() => ({ folder: "folder-1" as string | null }));

vi.mock("../src/lib/member-calendar/server/env", () => ({
  memberEnv: {
    // No public calendar: no copies (PRD 023).
    publicEventsCalendarId: () => null,
    calendarId: () => CAL,
    eventImagesFolderId: () => env.folder,
    siteOrigin: () => "https://ghostbustersva.com",
  },
}));
vi.mock("@vercel/functions", () => ({ waitUntil: () => {} }));
vi.mock("../src/lib/member-calendar/server/discord-calendar-board", () => ({
  calendarBoardEnabled: () => board.enabled,
  refreshCalendarBoard: async () => {
    board.refreshes++;
  },
}));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  appendEventEdit: async (entry: unknown) => {
    store.audit.push(entry);
  },
  withSyncLock: async (fn: () => Promise<unknown>) => fn(),
  saveFingerprint: async () => {},
}));
vi.mock("../src/lib/member-calendar/server/google-api", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/member-calendar/server/google-api")>();
  return {
    ...actual,
    getCalendarEvent: async (_cal: string, id: string) =>
      structuredClone(google.events.get(id) ?? null),
    insertEvent: async (
      _cal: string,
      body: Record<string, unknown>,
      options: { supportsAttachments?: boolean } = {},
    ) => {
      if (google.failInsert && google.failAfter > 0) {
        google.failAfter--;
      } else if (google.failInsert) {
        const status = google.failInsert;
        google.failInsert = 0;
        throw new actual.GoogleApiError(status, "fail");
      }
      if (google.events.has(body.id as string)) throw new actual.GoogleApiError(409, "duplicate");
      google.inserts.push({ body, supportsAttachments: Boolean(options.supportsAttachments) });
      const event = { ...structuredClone(body), etag: '"1"', organizer: { email: CAL } };
      google.events.set(body.id as string, event);
      return structuredClone(event);
    },
    uploadDriveFile: async (folderId: string, name: string, mimeType: string) => {
      google.uploads.push({ folderId, name, mimeType });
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
  };
});

import {
  blankEvent,
  createRequestFromDraft,
  dayEventId,
  draftFromEvent,
  isEventId,
  multiDayProblem,
  newEventId,
  planEventDays,
  validateDraft,
} from "../src/lib/member-calendar/event-draft";
import { splitDaySuffix } from "../src/lib/member-calendar/server/day-groups";
import {
  buildInsertBody,
  createdFields,
  EditValidationError,
  firstDayLink,
  parseCreateRequest,
} from "../src/lib/member-calendar/server/event-edit";
import {
  createCalendarEvent,
  EventIdTakenError,
  PartialCreateError,
} from "../src/lib/member-calendar/server/event-create-service";
import type { EventCreateRequest } from "../src/lib/member-calendar/types";

const REQUEST: EventCreateRequest = {
  eventId: ID,
  title: "RVA - Picnic",
  when: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
  location: "Maymont",
  description: "<b>Bring</b> snacks.",
  image: false,
};

const JPEG = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 1]), mimeType: "image/jpeg" as const };

beforeEach(() => {
  google.events.clear();
  google.inserts.length = 0;
  google.failInsert = 0;
  google.failAfter = 0;
  google.uploads.length = 0;
  google.shared.length = 0;
  google.trashed.length = 0;
  google.failShare = false;
  store.audit.length = 0;
  board.enabled = true;
  board.refreshes = 0;
  env.folder = "folder-1";
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("event IDs (R3.6)", () => {
  it("makes 32 characters Google accepts", () => {
    const id = newEventId();
    expect(id).toMatch(/^[a-v0-9]{32}$/);
    expect(isEventId(id)).toBe(true);
    expect(newEventId()).not.toBe(id);
  });

  it("refuses other IDs", () => {
    expect(isEventId("short")).toBe(false);
    expect(isEventId(`${ID.slice(0, 31)}w`)).toBe(false);
    expect(isEventId(ID.toUpperCase())).toBe(false);
  });
});

describe("parseCreateRequest (R3.2, R3.3)", () => {
  it("accepts a full request and trims text", () => {
    expect(
      parseCreateRequest({ ...REQUEST, title: "  RVA - Picnic ", location: " Maymont " }),
    ).toEqual(REQUEST);
  });

  it("accepts all-day events", () => {
    const when = { allDay: true, startDate: "2027-01-03", endDate: "2027-01-05" };
    expect(parseCreateRequest({ ...REQUEST, when }).when).toEqual(when);
  });

  it("refuses bad shapes", () => {
    for (const bad of [
      null,
      { ...REQUEST, eventId: "x" },
      { ...REQUEST, when: { allDay: false, start: "2027-01-03T18:00" } },
      { ...REQUEST, location: 3 },
      { ...REQUEST, image: "yes" },
    ]) {
      expect(() => parseCreateRequest(bad)).toThrow("Bad request.");
    }
  });

  it("uses the same rules as an edit", () => {
    expect(() => parseCreateRequest({ ...REQUEST, title: "  " })).toThrow("Add a title.");
    expect(() =>
      parseCreateRequest({
        ...REQUEST,
        when: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T17:00" },
      }),
    ).toThrow(EditValidationError);
    expect(() => parseCreateRequest({ ...REQUEST, description: "x".repeat(9000) })).toThrow(
      "too long",
    );
  });
});

describe("buildInsertBody (R3.5)", () => {
  it("sets the ID, title, time and text, and no guests", () => {
    expect(buildInsertBody(REQUEST)).toEqual({
      id: ID,
      summary: "RVA - Picnic",
      start: { dateTime: "2027-01-03T18:00:00", timeZone: "America/New_York" },
      end: { dateTime: "2027-01-03T20:00:00", timeZone: "America/New_York" },
      location: "Maymont",
      description: "<b>Bring</b> snacks.",
    });
  });

  it("uses dates for all-day events and leaves out empty text", () => {
    const body = buildInsertBody({
      ...REQUEST,
      when: { allDay: true, startDate: "2027-01-03", endDate: "2027-01-04" },
      location: "",
      description: "",
    });
    expect(body).toEqual({
      id: ID,
      summary: "RVA - Picnic",
      start: { date: "2027-01-03" },
      end: { date: "2027-01-04" },
    });
  });

  it("sanitizes the description", () => {
    const body = buildInsertBody({ ...REQUEST, description: "<script>x</script><p>Hi</p>" });
    expect(body.description).not.toContain("script");
  });

  it("attaches the image without its read-only file ID", () => {
    const body = buildInsertBody(REQUEST, {
      fileId: "f",
      fileUrl: "https://drive/f",
      title: "Hero.jpg",
      mimeType: "image/jpeg",
    });
    expect(body.attachments).toEqual([
      { fileUrl: "https://drive/f", title: "Hero.jpg", mimeType: "image/jpeg" },
    ]);
  });

  it("names the fields a create set, for the audit", () => {
    expect(createdFields(REQUEST)).toEqual(["title", "when", "location", "description"]);
    expect(createdFields({ ...REQUEST, location: "", description: "", image: true })).toEqual([
      "title",
      "when",
      "image",
    ]);
  });
});

describe("createCalendarEvent (R3, R4)", () => {
  const create = (request: Partial<EventCreateRequest> = {}, image?: typeof JPEG) =>
    createCalendarEvent({
      request: { ...REQUEST, ...request },
      creator: { email: "Officer@gmail.com" },
      image,
    });

  it("inserts the event, audits it and refreshes the board", async () => {
    const outcome = await create();
    expect(outcome.event.id).toBe(ID);
    expect(outcome.imageSharing).toBe("not-needed");
    expect(google.inserts).toEqual([
      { body: buildInsertBody(REQUEST), supportsAttachments: false },
    ]);
    expect(store.audit).toEqual([
      expect.objectContaining({
        action: "create",
        editor: "officer@gmail.com",
        eventId: ID,
        fields: ["title", "when", "location", "description"],
      }),
    ]);
    expect(board.refreshes).toBe(1);
  });

  it("doesn't refresh the board when it isn't set up", async () => {
    board.enabled = false;
    await create();
    expect(board.refreshes).toBe(0);
  });

  it("uploads, shares and attaches the image, named for the event", async () => {
    const outcome = await create({ image: true }, JPEG);
    expect(google.uploads).toEqual([
      { folderId: "folder-1", name: "2027-01-03 RVA - Picnic.jpg", mimeType: "image/jpeg" },
    ]);
    expect(google.shared).toEqual(["file-1"]);
    expect(google.inserts[0].supportsAttachments).toBe(true);
    expect(google.inserts[0].body.attachments).toEqual([
      {
        fileUrl: "https://drive.google.com/file/d/file-1/view",
        title: "2027-01-03 RVA - Picnic.jpg",
        mimeType: "image/jpeg",
      },
    ]);
    expect(outcome.imageSharing).toBe("shared");
  });

  it("still creates the event when link sharing fails, and says so", async () => {
    google.failShare = true;
    const outcome = await create({ image: true }, JPEG);
    expect(google.inserts).toHaveLength(1);
    expect(outcome.imageSharing).toBe("failed");
  });

  it("needs the image when the request says there is one", async () => {
    await expect(create({ image: true })).rejects.toThrow("Choose an image");
    expect(google.inserts).toEqual([]);
  });

  it("trashes the upload when the insert fails", async () => {
    google.failInsert = 500;
    await expect(create({ image: true }, JPEG)).rejects.toThrow();
    expect(google.trashed).toEqual(["file-1"]);
    expect(store.audit).toEqual([]);
  });

  it("returns the first event when the same request comes twice (R3.6)", async () => {
    const first = await create({ image: true }, JPEG);
    const second = await create({ image: true }, JPEG);
    expect(second.event.id).toBe(first.event.id);
    expect(google.inserts).toHaveLength(1);
    // The repeat's upload isn't used.
    expect(google.trashed).toEqual(["file-2"]);
    expect(store.audit).toHaveLength(1);
  });

  it("refuses an ID that belongs to a deleted event", async () => {
    google.events.set(ID, { id: ID, status: "cancelled", organizer: { email: CAL } });
    await expect(create()).rejects.toBeInstanceOf(EventIdTakenError);
  });

  it("refuses an ID that belongs to someone else's event", async () => {
    google.events.set(ID, { id: ID, organizer: { email: "someone@gmail.com" } });
    await expect(create()).rejects.toBeInstanceOf(EventIdTakenError);
  });

  it("refuses an image when the image folder isn't set up", async () => {
    env.folder = null;
    await expect(create({ image: true }, JPEG)).rejects.toThrow("isn't set up");
    expect(google.inserts).toEqual([]);
  });
});

describe("the new-event form's start (R2.3)", () => {
  it("starts tomorrow, 6 to 8 PM Eastern, with nothing filled in", () => {
    // 11:30 PM Eastern on Jan 2 is already Jan 3 in UTC.
    const event = blankEvent(ID, new Date("2027-01-03T04:30:00Z"));
    expect(event).toMatchObject({
      id: ID,
      title: "",
      rawTitle: "",
      chapter: null,
      interest: false,
      allDay: false,
      start: "2027-01-03T18:00:00",
      end: "2027-01-03T20:00:00",
      organizedBySite: true,
    });
    expect(draftFromEvent(event)).toMatchObject({
      title: "",
      startDate: "2027-01-03",
      startTime: "18:00",
      endTime: "20:00",
    });
  });

  it("builds the request from the draft with the chapter and Interest prefixes", () => {
    const draft = {
      ...draftFromEvent(blankEvent(ID, new Date("2027-01-02T12:00:00Z"))),
      chapter: "central" as const,
      interest: true,
      title: " Picnic ",
      location: " Maymont ",
    };
    expect(createRequestFromDraft(ID, draft, true)).toEqual({
      eventId: ID,
      title: "Interest - Central - Picnic",
      when: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
      location: "Maymont",
      description: "",
      image: true,
    });
  });

  it("says when a blank form has problems", () => {
    const event = blankEvent(ID);
    expect(validateDraft(event, draftFromEvent(event))).toEqual({ title: "Add a title." });
  });
});

describe("multi-day events (R5)", () => {
  const timed = (start: string, end: string) => ({ allDay: false as const, start, end });

  it("makes one event per day with weekday labels, same hours each day (R5.1, R5.2)", () => {
    // Fri Jan 8 to Sun Jan 10, 2027.
    expect(planEventDays("Con", timed("2027-01-08T09:00", "2027-01-10T17:00"))).toEqual([
      { title: "Con (Friday)", when: timed("2027-01-08T09:00", "2027-01-08T17:00") },
      { title: "Con (Saturday)", when: timed("2027-01-09T09:00", "2027-01-09T17:00") },
      { title: "Con (Sunday)", when: timed("2027-01-10T09:00", "2027-01-10T17:00") },
    ]);
  });

  it("splits all-day events into all-day days", () => {
    const days = planEventDays("Con", {
      allDay: true,
      startDate: "2027-01-08",
      endDate: "2027-01-10",
    });
    expect(days).toEqual([
      {
        title: "Con (Friday)",
        when: { allDay: true, startDate: "2027-01-08", endDate: "2027-01-09" },
      },
      {
        title: "Con (Saturday)",
        when: { allDay: true, startDate: "2027-01-09", endDate: "2027-01-10" },
      },
    ]);
  });

  it("uses weekdays up to a week, then Day N (R5.2)", () => {
    const week = planEventDays("Camp", timed("2027-01-04T09:00", "2027-01-10T17:00"));
    expect(week.map((d) => d.title.slice(5))).toEqual([
      "(Monday)",
      "(Tuesday)",
      "(Wednesday)",
      "(Thursday)",
      "(Friday)",
      "(Saturday)",
      "(Sunday)",
    ]);
    const longer = planEventDays("Camp", timed("2027-01-04T09:00", "2027-01-11T17:00"));
    expect(longer.map((d) => d.title)).toEqual(
      Array.from({ length: 8 }, (_, i) => `Camp (Day ${i + 1})`),
    );
  });

  it("titles the days so PRD 017 groups them", () => {
    for (const day of planEventDays(
      "Central - Con",
      timed("2027-01-08T09:00", "2027-01-20T17:00"),
    )) {
      expect(splitDaySuffix(day.title)?.base).toBe("Central - Con");
    }
  });

  it("keeps one-day and overnight events as one event", () => {
    const one = timed("2027-01-08T09:00", "2027-01-08T17:00");
    expect(planEventDays("Con", one)).toEqual([{ title: "Con", when: one }]);
    const overnight = timed("2027-01-08T20:00", "2027-01-09T02:00");
    expect(planEventDays("Lock-in", overnight)).toEqual([{ title: "Lock-in", when: overnight }]);
  });

  it("limits days and refuses titles that already have a day (R5.5)", () => {
    expect(multiDayProblem("Con", timed("2027-01-01T09:00", "2027-01-14T17:00"))).toBeNull();
    expect(multiDayProblem("Con", timed("2027-01-01T09:00", "2027-01-15T17:00"))).toMatchObject({
      field: "when",
    });
    expect(
      multiDayProblem("Con (Saturday)", timed("2027-01-08T09:00", "2027-01-09T17:00")),
    ).toMatchObject({
      field: "title",
    });
    // A one-day event may end in anything.
    expect(
      multiDayProblem("Con (Saturday)", timed("2027-01-09T09:00", "2027-01-09T17:00")),
    ).toBeNull();
    expect(
      multiDayProblem("x".repeat(195), timed("2027-01-08T09:00", "2027-01-09T17:00")),
    ).toMatchObject({
      field: "title",
    });
  });

  it("refuses those in the request and the form too", () => {
    expect(() =>
      parseCreateRequest({
        ...REQUEST,
        title: "Con (Day 1)",
        when: timed("2027-01-08T09:00", "2027-01-09T17:00"),
      }),
    ).toThrow("Leave the day off the title");
    const event = blankEvent(ID, new Date("2027-01-02T12:00:00Z"));
    const draft = { ...draftFromEvent(event), title: "Con", endDate: "2027-01-30" };
    expect(validateDraft(event, draft, true)).toEqual({ when: expect.stringContaining("14 days") });
    // Editing isn't affected.
    expect(validateDraft(event, draft)).toEqual({});
  });

  it("gives each day its own ID, the first day the form's (R5.6)", () => {
    expect(dayEventId(ID, 0)).toBe(ID);
    expect(dayEventId(ID, 1)).toBe(`${ID}02`);
    expect(dayEventId(ID, 13)).toBe(`${ID}14`);
  });

  it("writes the link line with escaped text (R5.3)", () => {
    expect(
      firstDayLink({
        day: 2,
        days: 3,
        firstTitle: "Con <b> & (Friday)",
        firstUrl: "https://x/?a=1&b=2",
      }),
    ).toBe(
      '<p>Day 2 of 3. First day: <a href="https://x/?a=1&amp;b=2">Con &lt;b&gt; &amp; (Friday)</a></p>',
    );
  });

  describe("createCalendarEvent", () => {
    const THREE_DAYS = timed("2027-01-08T09:00", "2027-01-10T17:00");
    const create = (request: Partial<EventCreateRequest> = {}, image?: typeof JPEG) =>
      createCalendarEvent({
        request: { ...REQUEST, title: "Central - Con", when: THREE_DAYS, ...request },
        creator: { email: "officer@gmail.com" },
        image,
      });
    const FIRST_URL = `https://ghostbustersva.com/members/calendar?event=${ID}`;
    const at = (date: string) => ({ dateTime: `${date}T09:00:00`, timeZone: "America/New_York" });

    it("inserts each day, later days linking to the first", async () => {
      const outcome = await create();
      expect(google.inserts.map((i) => [i.body.id, i.body.summary, i.body.start])).toEqual([
        [ID, "Central - Con (Friday)", at("2027-01-08")],
        [`${ID}02`, "Central - Con (Saturday)", at("2027-01-09")],
        [`${ID}03`, "Central - Con (Sunday)", at("2027-01-10")],
      ]);
      expect(google.inserts[0].body.description).toBe("<b>Bring</b> snacks.");
      expect(google.inserts[1].body.description).toBe(
        `<p>Day 2 of 3. First day: <a href="${FIRST_URL}" target="_blank" rel="noopener noreferrer">Central - Con (Friday)</a></p><b>Bring</b> snacks.`,
      );
      expect(google.inserts[2].body.description).toContain("Day 3 of 3.");
      expect(outcome.event.id).toBe(ID);
      expect(outcome.days.map((d) => d.id)).toEqual([ID, `${ID}02`, `${ID}03`]);
      expect(store.audit).toHaveLength(3);
      expect(board.refreshes).toBe(1);
    });

    it("links later days even when there's no description", async () => {
      await create({ description: "" });
      expect(google.inserts[0].body.description).toBeUndefined();
      expect(google.inserts[1].body.description).toContain("First day:");
    });

    it("uploads the image once and attaches it to every day", async () => {
      await create({ image: true }, JPEG);
      expect(google.uploads).toEqual([
        {
          folderId: "folder-1",
          name: "2027-01-08 Central - Con (Friday).jpg",
          mimeType: "image/jpeg",
        },
      ]);
      expect(google.inserts.map((i) => (i.body.attachments as unknown[]).length)).toEqual([
        1, 1, 1,
      ]);
    });

    it("reports a partial failure, and a retry adds only the missing days (R5.7)", async () => {
      google.failInsert = 500;
      google.failAfter = 1;
      const error = await create({ image: true }, JPEG).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PartialCreateError);
      expect(error).toMatchObject({ added: 1, total: 3 });
      // The first day uses the image, so it's kept.
      expect(google.trashed).toEqual([]);

      const retry = await create({ image: true }, JPEG);
      expect(google.inserts.map((i) => i.body.id)).toEqual([ID, `${ID}02`, `${ID}03`]);
      expect(retry.days.map((d) => d.id)).toEqual([ID, `${ID}02`, `${ID}03`]);
      expect(store.audit).toHaveLength(3);
    });

    it("returns every day when the whole request repeats", async () => {
      await create({ image: true }, JPEG);
      const again = await create({ image: true }, JPEG);
      expect(again.days).toHaveLength(3);
      expect(google.inserts).toHaveLength(3);
      expect(google.trashed).toEqual(["file-2"]);
    });

    it("refuses a description that's too long with the link added", async () => {
      await expect(create({ description: "x".repeat(7990) })).rejects.toThrow("first day");
      expect(google.inserts).toEqual([]);
    });
  });
});
