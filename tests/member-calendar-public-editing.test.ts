/** PRD 023, phase 2: editing public events (R4). */
import { describe, expect, it } from "vitest";
import { dayGroupSize } from "../src/lib/member-calendar/day-suffix";
import {
  blankEvent,
  createRequestFromDraft,
  diffDraft,
  draftFromEvent,
  rebaseDraft,
  validateDraft,
  type EventDraft,
} from "../src/lib/member-calendar/event-draft";
import { composeDescription } from "../src/lib/member-calendar/public-events";
import { changeLines } from "../src/lib/member-calendar/server/event-edit-notify";
import { checkValues } from "../src/lib/member-calendar/server/event-edit";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";
import {
  dayGroupPublicPatches,
  sharedPublicChanged,
} from "../src/lib/member-calendar/server/public-day-groups";
import { parsePublicDescription } from "../src/lib/member-calendar/server/public-events";
import type { CalendarEvent } from "../src/lib/member-calendar/types";

const ID = "0123456789abcdef0123456789abcdef";

function event(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    ...blankEvent(ID, new Date("2027-01-01T12:00:00Z")),
    title: "Picnic",
    rawTitle: "Picnic",
    start: "2027-01-03T08:00:00",
    end: "2027-01-03T16:00:00",
    descriptionHtml: "Meet at 8.",
    ...overrides,
  };
}

const PUBLIC = {
  isPublic: true,
  publicDescriptionHtml: "Come say hi!",
  publicTimes: { start: "10:00", end: "14:00" },
} as const;

const edit = (base: CalendarEvent, patch: Partial<EventDraft>): EventDraft => ({
  ...draftFromEvent(base),
  ...patch,
});

describe("the draft's public fields (R4.1–R4.3, R4.7)", () => {
  it("starts from the event's public block", () => {
    expect(draftFromEvent(event(PUBLIC))).toMatchObject({
      isPublic: true,
      publicHtml: "Come say hi!",
      publicStartTime: "10:00",
      publicEndTime: "14:00",
    });
  });

  it("has nothing to save for an untouched public event", () => {
    const base = event(PUBLIC);
    expect(diffDraft(base, draftFromEvent(base))).toEqual({});
  });

  it("counts turning Public on as a description change, with the whole description", () => {
    const base = event();
    const changes = diffDraft(base, edit(base, { isPublic: true, publicHtml: "Come say hi!" }));
    expect(changes.description?.from).toBe("Meet at 8.");
    expect(parsePublicDescription(changes.description!.to)).toMatchObject({
      isPublic: true,
      privateHtml: "Meet at 8.",
      publicHtml: "Come say hi!",
      publicTimes: null,
    });
  });

  it("drops the block when Public is turned off, though the draft keeps the text (R4.2)", () => {
    const base = event(PUBLIC);
    const draft = edit(base, { isPublic: false });
    expect(draft.publicHtml).toBe("Come say hi!");
    expect(diffDraft(base, draft).description?.to).toBe("Meet at 8.");
  });

  it("drops the block for an Interest event (R4.10)", () => {
    const base = event(PUBLIC);
    const changes = diffDraft(base, edit(base, { interest: true }));
    expect(changes.title?.to).toBe("Interest - Picnic");
    expect(changes.description?.to).toBe("Meet at 8.");
  });

  it("leaves public times out of all-day events (R4.9)", () => {
    const base = event({
      ...PUBLIC,
      allDay: true,
      start: "2027-01-03",
      end: "2027-01-04",
    });
    const to = diffDraft(base, edit(base, { publicHtml: "New." })).description!.to;
    expect(parsePublicDescription(to).publicTimes).toBeNull();
  });

  it("takes Google's public fields after a description conflict", () => {
    const base = event();
    const draft = edit(base, { isPublic: true, publicHtml: "Mine.", title: "Mine" });
    const next = rebaseDraft(draft, event(PUBLIC), ["description"]);
    expect(next).toMatchObject({ title: "Mine", isPublic: true, publicHtml: "Come say hi!" });
  });

  it("puts the public block in a new event's description", () => {
    const draft = edit(blankEvent(ID), {
      title: "Picnic",
      isPublic: true,
      publicHtml: "Come say hi!",
    });
    const request = createRequestFromDraft(ID, draft, false)!;
    expect(parsePublicDescription(request.description).publicHtml).toBe("Come say hi!");
  });
});

describe("checking the public fields (R4.8, R4.9)", () => {
  const base = event(PUBLIC);

  it("requires a public description", () => {
    expect(validateDraft(base, edit(base, { publicHtml: "<br>" })).publicDescription).toBe(
      "Required for public events.",
    );
    expect(validateDraft(base, edit(base, { publicHtml: "", isPublic: false }))).toEqual({});
  });

  it.each([
    [{ publicStartTime: "10:00", publicEndTime: "" }, "Enter both public times, or neither."],
    [
      { publicStartTime: "07:00", publicEndTime: "10:00" },
      "Public times must be within the event's times.",
    ],
    [
      { publicStartTime: "15:00", publicEndTime: "17:00" },
      "Public times must be within the event's times.",
    ],
    [
      { publicStartTime: "12:00", publicEndTime: "12:00" },
      "The public end has to be after the public start.",
    ],
  ])("rejects %o", (times, message) => {
    expect(validateDraft(base, edit(base, times)).publicTimes).toBe(message);
  });

  it.each([
    [{ publicStartTime: "08:00", publicEndTime: "16:00" }],
    [{ publicStartTime: "", publicEndTime: "" }],
  ])("accepts %o", (times) => {
    expect(validateDraft(base, edit(base, times))).toEqual({});
  });

  it("allows public times past midnight in an overnight event", () => {
    const overnight = event({
      ...PUBLIC,
      start: "2027-01-03T20:00:00",
      end: "2027-01-04T02:00:00",
    });
    const draft = edit(overnight, { publicStartTime: "22:00", publicEndTime: "01:00" });
    expect(validateDraft(overnight, draft)).toEqual({});
    const late = edit(overnight, { publicStartTime: "01:00", publicEndTime: "03:00" });
    expect(validateDraft(overnight, late).publicTimes).toBe(
      "Public times must be within the event's times.",
    );
  });

  it("refuses a public event without a public description on the server", () => {
    const description = "Meet at 8.<br><br>#public";
    expect(() => checkValues({ description })).toThrow("Public events need a public description.");
  });

  it("refuses a public Interest event on the server (R4.10)", () => {
    const description = composeDescription({
      isPublic: true,
      privateHtml: "",
      publicHtml: "Hi",
      publicTimes: null,
    });
    expect(() => checkValues({ title: "Interest - Picnic", description })).toThrow(
      "Interest events can't be public.",
    );
    expect(() => checkValues({ title: "Picnic", description })).not.toThrow();
  });
});

describe("Save and notify (R4.6)", () => {
  const publicDescription = (publicHtml: string) =>
    composeDescription({
      isPublic: true,
      privateHtml: "Meet at 8.",
      publicHtml,
      publicTimes: null,
    });

  it("doesn't mention a change only to the public text", () => {
    expect(
      changeLines({ description: { from: "Meet at 8.", to: publicDescription("Hi") } }),
    ).toEqual([]);
  });

  it("still mentions a change to the private part", () => {
    expect(
      changeLines({ description: { from: publicDescription("Hi"), to: "Meet at 9." } }),
    ).toEqual(["The description was updated."]);
  });
});

describe("multi-day events (R4.5)", () => {
  const day = (id: string, summary: string, description: string): GoogleEvent => ({
    id,
    etag: `"${id}"`,
    summary,
    description,
    start: { dateTime: "2027-01-02T10:00:00-05:00" },
    end: { dateTime: "2027-01-02T16:00:00-05:00" },
  });
  const block = (privateHtml: string, publicHtml: string, times: string | null = null) =>
    composeDescription({
      isPublic: true,
      privateHtml,
      publicHtml,
      publicTimes: times ? { start: times, end: "15:00" } : null,
    });

  it("copies Public and the public text, keeping each day's own part and times", () => {
    const saved = day("a", "Con (Saturday)", block("Sat setup.", "Come by!"));
    const sunday = day("b", "Con (Sunday)", block("Sun setup.", "Old text", "11:00"));
    const monday = day("c", "Con (Monday)", "Mon teardown.");
    const patches = dayGroupPublicPatches(saved, [saved, sunday, monday]);
    expect(patches.map((p) => p.event.id)).toEqual(["b", "c"]);
    expect(parsePublicDescription(patches[0].description)).toMatchObject({
      isPublic: true,
      privateHtml: "Sun setup.",
      publicHtml: "Come by!",
      publicTimes: { start: "11:00", end: "15:00" },
    });
    expect(parsePublicDescription(patches[1].description)).toMatchObject({
      privateHtml: "Mon teardown.",
      publicHtml: "Come by!",
      publicTimes: null,
    });
  });

  it("removes the block from the other days when Public is turned off", () => {
    const saved = day("a", "Con (Saturday)", "Sat setup.");
    const sunday = day("b", "Con (Sunday)", block("Sun setup.", "Come by!", "11:00"));
    const [patch] = dayGroupPublicPatches(saved, [saved, sunday]);
    expect(patch.description).toBe("Sun setup.");
  });

  it("leaves days that already match alone", () => {
    const saved = day("a", "Con (Saturday)", block("Sat.", "Come by!"));
    const sunday = day("b", "Con (Sunday)", block("Sun.", "Come by!"));
    expect(dayGroupPublicPatches(saved, [saved, sunday])).toEqual([]);
  });

  it("only spreads a change to Public or the public text", () => {
    const before = day("a", "Con (Saturday)", block("Sat.", "Come by!"));
    expect(sharedPublicChanged(before, day("a", "Con (Saturday)", block("New.", "Come by!")))).toBe(
      false,
    );
    expect(sharedPublicChanged(before, day("a", "Con (Saturday)", block("Sat.", "New!")))).toBe(
      true,
    );
    expect(sharedPublicChanged(before, day("a", "Con (Saturday)", "Sat."))).toBe(true);
  });

  it("counts a day's group in the browser", () => {
    const e = (id: string, rawTitle: string, start: string) => ({
      id,
      rawTitle,
      start,
      recurringEventId: null,
    });
    const events = [
      e("a", "RVA - Con (Saturday)", "2027-01-02T10:00:00"),
      e("b", "RVA - Con (Sunday)", "2027-01-03T10:00:00"),
      e("c", "RVA - Con (Saturday)", "2027-03-06T10:00:00"),
      e("d", "Picnic", "2027-01-02T10:00:00"),
    ];
    expect(dayGroupSize(events[0], events)).toBe(2);
    expect(dayGroupSize(events[2], events)).toBe(1);
    expect(dayGroupSize(events[3], events)).toBe(1);
  });
});
