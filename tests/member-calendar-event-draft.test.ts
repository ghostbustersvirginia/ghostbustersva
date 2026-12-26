/** PRD 018: the editor's draft model and the pure save rules. */
import { describe, expect, it } from "vitest";
import {
  buildRawTitle,
  diffDraft,
  draftFromEvent,
  draftWhen,
  rebaseDraft,
  validateDraft,
  whenFromEvent,
  whenProblem,
} from "../src/lib/member-calendar/event-draft";
import {
  auditEntry,
  buildEventPatch,
  countOwnValues,
  EditValidationError,
  findConflicts,
  imageFileName,
  imageTypeOf,
  mergeHeroAttachment,
  parseEditRequest,
  restoredAttendees,
} from "../src/lib/member-calendar/server/event-edit";
import { heroImageVersion } from "../src/lib/member-calendar/server/logic";
import { targetSize } from "../src/components/MemberCalendar/EventEditor/resize-image";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";
import type { CalendarEvent } from "../src/lib/member-calendar/types";

function calendarEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: "e1",
    recurringEventId: null,
    title: "Picnic",
    rawTitle: "RVA - Picnic",
    chapter: "central",
    interest: false,
    start: "2027-01-03T18:00:00-05:00",
    end: "2027-01-03T20:00:00-05:00",
    allDay: false,
    location: "Maymont",
    mapQuery: null,
    mapLabel: null,
    mapUrl: null,
    image: null,
    descriptionHtml: "<b>Bring</b> snacks",
    isPublic: false,
    publicDescriptionHtml: null,
    publicTimes: null,
    htmlLink: null,
    myStatus: null,
    counts: { yes: 0, maybe: 0, no: 0 },
    attendees: [],
    changedSinceRsvp: false,
    rsvpAllowed: true,
    rsvpBlockedReason: null,
    organizedBySite: true,
    discordThreadUrl: null,
    ...overrides,
  };
}

function googleEvent(overrides: Partial<GoogleEvent> = {}): GoogleEvent {
  return {
    id: "e1",
    etag: '"1"',
    summary: "RVA - Picnic",
    location: "Maymont",
    description: "<b>Bring</b> snacks",
    start: { dateTime: "2027-01-03T18:00:00-05:00", timeZone: "America/New_York" },
    end: { dateTime: "2027-01-03T20:00:00-05:00", timeZone: "America/New_York" },
    ...overrides,
  };
}

describe("buildRawTitle (R2.1)", () => {
  it("keeps the prefixes as written when only the title text changes", () => {
    expect(
      buildRawTitle("RVA - Picnic", { chapter: "central", interest: false, title: "Lunch" }),
    ).toBe("RVA - Lunch");
    expect(
      buildRawTitle("Interest - FXBG - Trunk or Treat", {
        chapter: "fredericksburg",
        interest: true,
        title: "Fall Fest",
      }),
    ).toBe("Interest - FXBG - Fall Fest");
  });

  it("keeps the chapter's own prefix text when only Interest changes", () => {
    expect(
      buildRawTitle("RVA - Picnic", { chapter: "central", interest: true, title: "Picnic" }),
    ).toBe("Interest - RVA - Picnic");
    expect(
      buildRawTitle("NoVA - (Interest) - Picnic", {
        chapter: "nova",
        interest: false,
        title: "Picnic",
      }),
    ).toBe("NoVA - Picnic");
  });

  it("uses the chapter's label for a new chapter, and no prefix for General", () => {
    expect(
      buildRawTitle("RVA - Picnic", { chapter: "nova", interest: false, title: "Picnic" }),
    ).toBe("NoVA - Picnic");
    expect(buildRawTitle("RVA - Picnic", { chapter: null, interest: false, title: "Picnic" })).toBe(
      "Picnic",
    );
    expect(buildRawTitle("", { chapter: "virtual", interest: false, title: "Movie night" })).toBe(
      "Virtual - Movie night",
    );
  });

  it("leaves dashes in a General title alone", () => {
    expect(
      buildRawTitle("Spider-Man - Movie", {
        chapter: null,
        interest: false,
        title: "Spider-Man - Film",
      }),
    ).toBe("Spider-Man - Film");
  });
});

describe("dates and times", () => {
  it("reads Google times as Eastern wall clock, across DST", () => {
    expect(whenFromEvent("2027-03-14T06:30:00Z", "2027-03-14T07:30:00Z", false)).toEqual({
      allDay: false,
      start: "2027-03-14T01:30",
      end: "2027-03-14T03:30",
    });
    expect(whenFromEvent("2027-11-07T01:30:00-04:00", "2027-11-07T01:30:00-05:00", false)).toEqual({
      allDay: false,
      start: "2027-11-07T01:30",
      end: "2027-11-07T01:30",
    });
  });

  it("shows an all-day end inclusive and saves it exclusive", () => {
    const event = calendarEvent({ allDay: true, start: "2027-03-13", end: "2027-03-15" });
    const draft = draftFromEvent(event);
    expect(draft).toMatchObject({ allDay: true, startDate: "2027-03-13", endDate: "2027-03-14" });
    expect(draftWhen(draft)).toEqual({
      allDay: true,
      startDate: "2027-03-13",
      endDate: "2027-03-15",
    });
    expect(diffDraft(event, draft)).toEqual({});
  });

  it("rejects an end before the start, and bad dates", () => {
    expect(
      whenProblem({ allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T18:00" }),
    ).toMatch(/after the start/);
    expect(whenProblem({ allDay: true, startDate: "2027-01-03", endDate: "2027-01-03" })).toMatch(
      /before the start/,
    );
    expect(whenProblem({ allDay: true, startDate: "2027-02-30", endDate: "2027-03-01" })).toMatch(
      /Enter/,
    );
    expect(
      whenProblem({ allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T19:00" }),
    ).toBeNull();
  });
});

describe("drafts", () => {
  it("diffs only the changed fields, with what the editor started from", () => {
    const event = calendarEvent();
    const draft = { ...draftFromEvent(event), title: "Lunch", startTime: "17:00" };
    expect(diffDraft(event, draft)).toEqual({
      title: { from: "RVA - Picnic", to: "RVA - Lunch" },
      when: {
        from: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
        to: { allDay: false, start: "2027-01-03T17:00", end: "2027-01-03T20:00" },
      },
    });
  });

  it("asks for a title, and catches a title that reads as a chapter", () => {
    const event = calendarEvent();
    expect(validateDraft(event, { ...draftFromEvent(event), title: " " }).title).toBe(
      "Add a title.",
    );
    const general = calendarEvent({ rawTitle: "Picnic", chapter: null });
    expect(
      validateDraft(general, { ...draftFromEvent(general), title: "NoVA - Picnic" }).title,
    ).toMatch(/chapter name/);
    expect(validateDraft(event, draftFromEvent(event))).toEqual({});
  });
});

describe("rebaseDraft (R4.4)", () => {
  it("takes Google's values for conflicting fields and keeps the editor's other changes", () => {
    const event = calendarEvent();
    const draft = { ...draftFromEvent(event), title: "Lunch", location: "Byrd Park" };
    const current = calendarEvent({ location: "Libby Hill", start: "2027-01-03T19:00:00-05:00" });
    expect(rebaseDraft(draft, current, ["location"])).toMatchObject({
      title: "Lunch",
      location: "Libby Hill",
      startTime: "18:00",
    });
    expect(rebaseDraft(draft, current, ["when"])).toMatchObject({
      location: "Byrd Park",
      startTime: "19:00",
    });
  });
});

describe("parseEditRequest (R4.2, R4.3)", () => {
  const when = {
    from: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
    to: { allDay: false, start: "2027-01-04T18:00", end: "2027-01-04T20:00" },
  };

  it("accepts a valid edit", () => {
    expect(
      parseEditRequest({
        eventId: "e1",
        scope: "single",
        changes: { when, title: { from: "a", to: "b" } },
      }),
    ).toEqual({
      eventId: "e1",
      scope: "single",
      notify: false,
      changes: { when, title: { from: "a", to: "b" } },
    });
  });

  it("refuses date and time changes to a series, empty saves, unknown fields and empty titles", () => {
    expect(() => parseEditRequest({ eventId: "e1", scope: "series", changes: { when } })).toThrow(
      /only be saved to this event/,
    );
    expect(() => parseEditRequest({ eventId: "e1", changes: {} })).toThrow(/Nothing to save/);
    expect(() =>
      parseEditRequest({ eventId: "e1", changes: { attendees: { from: "", to: "" } } }),
    ).toThrow(EditValidationError);
    expect(() =>
      parseEditRequest({ eventId: "e1", changes: { title: { from: "a", to: "  " } } }),
    ).toThrow(/Add a title/);
    expect(() =>
      parseEditRequest({ eventId: "", changes: { title: { from: "a", to: "b" } } }),
    ).toThrow(EditValidationError);
  });
});

describe("findConflicts (R4.4)", () => {
  it("flags only changed fields whose value moved on", () => {
    const current = googleEvent({ location: "Elsewhere" });
    expect(
      findConflicts(current, {
        title: { from: "RVA - Picnic", to: "RVA - Lunch" },
        location: { from: "Maymont", to: "Byrd Park" },
      }),
    ).toEqual(["location"]);
  });

  it("compares descriptions as sanitized HTML, and times as Eastern wall clock", () => {
    const current = googleEvent({ start: { dateTime: "2027-01-03T23:00:00Z" } });
    expect(
      findConflicts(current, {
        description: { from: "<b>Bring</b> snacks", to: "x" },
        when: {
          from: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
          to: { allDay: false, start: "2027-01-03T19:00", end: "2027-01-03T20:00" },
        },
      }),
    ).toEqual([]);
  });
});

describe("buildEventPatch (R4.5, R4.7)", () => {
  it("sends only the changed fields, sanitized, and never attendees", () => {
    const body = buildEventPatch({
      title: { from: "", to: " RVA - Lunch " },
      description: { from: "", to: '<p onclick="x()">Hi<script>bad()</script></p>' },
      when: {
        from: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
        to: { allDay: true, startDate: "2027-01-03", endDate: "2027-01-04" },
      },
    });
    expect(body).toEqual({
      summary: "RVA - Lunch",
      description: "<p>Hi</p>",
      start: { date: "2027-01-03", dateTime: null, timeZone: null },
      end: { date: "2027-01-04", dateTime: null, timeZone: null },
    });
    expect(body).not.toHaveProperty("attendees");
  });
});

describe("restoredAttendees (R5.2)", () => {
  const before = googleEvent({
    attendees: [
      { email: "Yes@gmail.com", responseStatus: "accepted" },
      { email: "maybe@gmail.com", responseStatus: "tentative" },
      { email: "quick@gmail.com", responseStatus: "accepted" },
      { email: "new@gmail.com", responseStatus: "needsAction" },
    ],
  });

  it("puts back cleared responses, keeping answers given since the move", () => {
    const moved = googleEvent({
      attendees: [
        { email: "yes@gmail.com", responseStatus: "needsAction", displayName: "Y" },
        { email: "maybe@gmail.com", responseStatus: "needsAction" },
        { email: "quick@gmail.com", responseStatus: "declined" },
        { email: "new@gmail.com", responseStatus: "needsAction" },
      ],
    });
    expect(restoredAttendees(before, moved)).toEqual([
      { email: "yes@gmail.com", responseStatus: "accepted", displayName: "Y" },
      { email: "maybe@gmail.com", responseStatus: "tentative" },
      { email: "quick@gmail.com", responseStatus: "declined" },
      { email: "new@gmail.com", responseStatus: "needsAction" },
    ]);
  });

  it("returns null when nothing was cleared", () => {
    expect(restoredAttendees(before, before)).toBeNull();
  });
});

describe("countOwnValues (R4.6) and auditEntry (R4.12)", () => {
  it("counts occurrences with their own value for a changed field", () => {
    const master = googleEvent({ id: "m" });
    const instances = [
      googleEvent({ id: "m_1" }),
      googleEvent({ id: "m_2", location: "Own venue" }),
      googleEvent({ id: "m_3", summary: "RVA - Own title" }),
    ];
    expect(countOwnValues(master, instances, { location: { from: "", to: "x" } })).toBe(1);
    expect(
      countOwnValues(master, instances, {
        location: { from: "", to: "x" },
        title: { from: "", to: "y" },
      }),
    ).toBe(2);
  });

  it("records field names, never values", () => {
    const entry = auditEntry({
      editor: "Officer@Gmail.com",
      eventId: "e1",
      scope: "single",
      changes: { location: { from: "secret", to: "place" } },
      notified: false,
      now: new Date("2027-01-01T00:00:00Z"),
    });
    expect(entry).toEqual({
      at: "2027-01-01T00:00:00.000Z",
      action: "edit",
      editor: "officer@gmail.com",
      eventId: "e1",
      scope: "single",
      fields: ["location"],
      notified: false,
    });
    expect(JSON.stringify(entry)).not.toContain("secret");
  });
});

describe("images (R4.8, R4.9)", () => {
  const HERO = {
    fileId: "h",
    fileUrl: "https://drive/h",
    title: "Hero.jpg",
    mimeType: "image/jpeg",
  };
  const FLYER = {
    fileId: "f",
    fileUrl: "https://drive/f",
    title: "Flyer.pdf",
    mimeType: "application/pdf",
  };
  const NEW = { fileUrl: "https://drive/new", title: "New.png", mimeType: "image/png" };

  it("reads the type from the first bytes", () => {
    expect(imageTypeOf(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
      "image/png",
    );
    expect(imageTypeOf(new Uint8Array([0xff, 0xd8, 0xff, 0xdb]))).toBe("image/jpeg");
    expect(imageTypeOf(new TextEncoder().encode("GIF89a"))).toBeNull();
    expect(imageTypeOf(new Uint8Array([0x89, 0x50]))).toBeNull();
  });

  it("puts the new hero first, drops the old one, keeps the rest in order", () => {
    const pdf2 = { ...FLYER, fileId: "f2", title: "Map.pdf" };
    expect(mergeHeroAttachment([FLYER, HERO, pdf2], NEW).map((a) => a.title)).toEqual([
      "New.png",
      "Flyer.pdf",
      "Map.pdf",
    ]);
    expect(mergeHeroAttachment([HERO, FLYER], null)).toEqual([
      { fileUrl: "https://drive/f", title: "Flyer.pdf", mimeType: "application/pdf" },
    ]);
    expect(mergeHeroAttachment(undefined, NEW)).toEqual([NEW]);
  });

  it("only replaces the first image; a second image stays as an attachment", () => {
    const second = { ...HERO, fileId: "h2", title: "Second.jpg" };
    expect(mergeHeroAttachment([HERO, second], NEW).map((a) => a.title)).toEqual([
      "New.png",
      "Second.jpg",
    ]);
  });

  it("names uploads by date and title, safe for Drive", () => {
    const event = {
      id: "e",
      summary: 'RVA - Picnic / BBQ: "fun"',
      start: { dateTime: "2027-01-03T18:00:00-05:00" },
    } as GoogleEvent;
    expect(imageFileName(event, "image/jpeg")).toBe("2027-01-03 RVA - Picnic BBQ fun.jpg");
    expect(imageFileName({ id: "e", start: { date: "2027-02-01" } }, "image/png")).toBe(
      "2027-02-01 Event.png",
    );
  });

  it("parses and checks image changes", () => {
    const base = { eventId: "e1", scope: "single" };
    expect(
      parseEditRequest({ ...base, changes: { image: { from: "v1", to: "remove" } } }).changes,
    ).toEqual({ image: { from: "v1", to: "remove" } });
    expect(() =>
      parseEditRequest({ ...base, changes: { image: { from: null, to: "remove" } } }),
    ).toThrow(/no image/);
    expect(() => parseEditRequest({ ...base, changes: { image: { to: "set" } } })).toThrow(
      EditValidationError,
    );
    expect(() =>
      parseEditRequest({ ...base, changes: { image: { from: null, to: "replace" } } }),
    ).toThrow(EditValidationError);
  });

  it("flags a conflict when the hero changed since the editor opened it", () => {
    const event = { id: "e", attachments: [HERO] } as GoogleEvent;
    const version = heroImageVersion(HERO);
    expect(findConflicts(event, { image: { from: version, to: "remove" } })).toEqual([]);
    expect(findConflicts(event, { image: { from: null, to: "set" } })).toEqual(["image"]);
  });

  it("writes attachments only for an image change", () => {
    const event = { id: "e", attachments: [HERO, FLYER] } as GoogleEvent;
    expect(buildEventPatch({ location: { from: "", to: "x" } }, event)).toEqual({ location: "x" });
    expect(
      buildEventPatch({ image: { from: heroImageVersion(HERO), to: "remove" } }, event),
    ).toEqual({
      attachments: [
        { fileUrl: "https://drive/f", title: "Flyer.pdf", mimeType: "application/pdf" },
      ],
    });
  });

  it("shrinks the long edge to 2400 px, keeping the aspect", () => {
    expect(targetSize(4800, 3200)).toEqual({ width: 2400, height: 1600 });
    expect(targetSize(1000, 3000)).toEqual({ width: 800, height: 2400 });
    expect(targetSize(1200, 800)).toEqual({ width: 1200, height: 800 });
  });

  it("counts occurrences with their own image", () => {
    const master = { id: "m", attachments: [HERO] } as GoogleEvent;
    const own = { id: "m_2", attachments: [FLYER] } as GoogleEvent;
    expect(countOwnValues(master, [master, own], { image: { from: null, to: "set" } })).toBe(1);
  });
});
