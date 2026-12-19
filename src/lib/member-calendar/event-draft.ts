/**
 * The event editor's draft model (PRD 018, R2, R9). Browser-safe: used by the
 * dialog to build changes, and by the server to validate and compare them.
 *
 * Dates and times are Eastern wall-clock values, as members see them. An
 * all-day event's end date is inclusive in the draft and exclusive in Google.
 */
import { Temporal } from "temporal-polyfill";
import { chapterPrefixText, getChapter, parseEventTitle, type ChapterKey } from "./chapters";
import type { CalendarEvent, EventChanges, EventWhen } from "./types";

export const EVENT_TIME_ZONE = "America/New_York";
export const MAX_TITLE_LENGTH = 200;
export const MAX_LOCATION_LENGTH = 1000;
/** Google's own description limit is about 8,000 characters. */
export const MAX_DESCRIPTION_LENGTH = 8000;
/** Uploaded images, under Vercel's 4.5 MB request limit (R4.8). */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/** Longest edge the browser shrinks images to before upload (R4.8). */
export const MAX_IMAGE_EDGE = 2400;

export interface EventDraft {
  chapter: ChapterKey | null;
  interest: boolean;
  /** The title without prefixes. */
  title: string;
  allDay: boolean;
  /** YYYY-MM-DD. */
  startDate: string;
  /** HH:mm; unused for all-day events. */
  startTime: string;
  /** YYYY-MM-DD, inclusive for all-day events. */
  endDate: string;
  endTime: string;
  location: string;
  descriptionHtml: string;
}

/* --- Dates and times ---------------------------------------------------- */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

function plainDate(value: string): Temporal.PlainDate | null {
  if (!DATE.test(value)) return null;
  try {
    return Temporal.PlainDate.from(value, { overflow: "reject" });
  } catch {
    return null;
  }
}

function plainDateTime(value: string): Temporal.PlainDateTime | null {
  if (!DATE_TIME.test(value)) return null;
  try {
    return Temporal.PlainDateTime.from(value, { overflow: "reject" });
  } catch {
    return null;
  }
}

/** A Google date-time (with or without an offset) as Eastern `YYYY-MM-DDTHH:mm`. */
function easternWallClock(value: string): string {
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const local = hasOffset
    ? Temporal.Instant.from(value).toZonedDateTimeISO(EVENT_TIME_ZONE).toPlainDateTime()
    : Temporal.PlainDateTime.from(value);
  return local.toString({ smallestUnit: "minute" });
}

/** An event's start and end (as Google or `CalendarEvent` give them) as an EventWhen. */
export function whenFromEvent(start: string, end: string, allDay: boolean): EventWhen {
  if (allDay) return { allDay: true, startDate: start.slice(0, 10), endDate: end.slice(0, 10) };
  return { allDay: false, start: easternWallClock(start), end: easternWallClock(end) };
}

export function sameWhen(a: EventWhen, b: EventWhen): boolean {
  if (a.allDay && b.allDay) return a.startDate === b.startDate && a.endDate === b.endDate;
  if (!a.allDay && !b.allDay) return a.start === b.start && a.end === b.end;
  return false;
}

/** Why `when` can't be saved, or null if it can. */
export function whenProblem(when: EventWhen): string | null {
  if (when.allDay) {
    const start = plainDate(when.startDate);
    const end = plainDate(when.endDate);
    if (!start || !end) return "Enter a start and end date.";
    if (Temporal.PlainDate.compare(end, start) <= 0)
      return "The end date can't be before the start.";
    return null;
  }
  const start = plainDateTime(when.start);
  const end = plainDateTime(when.end);
  if (!start || !end) return "Enter a start and end date and time.";
  if (Temporal.PlainDateTime.compare(end, start) <= 0) return "The end has to be after the start.";
  return null;
}

type GoogleDateTimePatch = {
  date: string | null;
  dateTime: string | null;
  timeZone: string | null;
};

/**
 * Google `start`/`end` for a PATCH. The unused field is sent as null, so an
 * event can switch between all-day and timed (Google merges nested objects).
 */
export function whenToGoogle(when: EventWhen): {
  start: GoogleDateTimePatch;
  end: GoogleDateTimePatch;
} {
  if (when.allDay) {
    return {
      start: { date: when.startDate, dateTime: null, timeZone: null },
      end: { date: when.endDate, dateTime: null, timeZone: null },
    };
  }
  return {
    start: { date: null, dateTime: `${when.start}:00`, timeZone: EVENT_TIME_ZONE },
    end: { date: null, dateTime: `${when.end}:00`, timeZone: EVENT_TIME_ZONE },
  };
}

/* --- Titles ------------------------------------------------------------- */

/**
 * The full title to save: `[Interest - ]<chapter prefix> - <title>` (R2.1).
 * If the chapter and Interest flag haven't changed, the original prefixes are
 * kept exactly as written and only the title text is swapped. A new chapter
 * uses its label; General has no prefix.
 */
export function buildRawTitle(
  originalRaw: string,
  draft: Pick<EventDraft, "chapter" | "interest" | "title">,
): string {
  const title = draft.title.trim();
  const raw = originalRaw.trim();
  const parsed = parseEventTitle(raw);
  if (raw && draft.chapter === parsed.chapter && draft.interest === parsed.interest) {
    if (raw.endsWith(parsed.title))
      return `${raw.slice(0, raw.length - parsed.title.length)}${title}`;
  }
  const prefix =
    draft.chapter === null
      ? null
      : ((draft.chapter === parsed.chapter ? chapterPrefixText(raw) : null) ??
        getChapter(draft.chapter)?.label ??
        null);
  return `${draft.interest ? "Interest - " : ""}${prefix ? `${prefix} - ` : ""}${title}`;
}

/* --- Drafts ------------------------------------------------------------- */

function addDays(date: string, days: number): string {
  return Temporal.PlainDate.from(date).add({ days }).toString();
}

export function draftFromEvent(event: CalendarEvent): EventDraft {
  const when = whenFromEvent(event.start, event.end, event.allDay);
  const base = {
    chapter: event.chapter,
    interest: event.interest,
    title: event.rawTitle.trim() ? event.title : "",
    location: event.location ?? "",
    descriptionHtml: event.descriptionHtml ?? "",
  };
  if (when.allDay) {
    return {
      ...base,
      allDay: true,
      startDate: when.startDate,
      startTime: "",
      endDate: addDays(when.endDate, -1),
      endTime: "",
    };
  }
  return {
    ...base,
    allDay: false,
    startDate: when.start.slice(0, 10),
    startTime: when.start.slice(11),
    endDate: when.end.slice(0, 10),
    endTime: when.end.slice(11),
  };
}

/** The draft's date and time as an EventWhen, or null if a date is missing or invalid. */
export function draftWhen(draft: EventDraft): EventWhen | null {
  if (draft.allDay) {
    if (!plainDate(draft.startDate) || !plainDate(draft.endDate)) return null;
    return { allDay: true, startDate: draft.startDate, endDate: addDays(draft.endDate, 1) };
  }
  return {
    allDay: false,
    start: `${draft.startDate}T${draft.startTime}`,
    end: `${draft.endDate}T${draft.endTime}`,
  };
}

export type DraftProblems = Partial<Record<"title" | "when" | "location" | "description", string>>;

/** Messages to show next to fields; empty when the draft can be saved. */
export function validateDraft(event: CalendarEvent, draft: EventDraft): DraftProblems {
  const problems: DraftProblems = {};
  const raw = buildRawTitle(event.rawTitle, draft);
  if (!draft.title.trim()) {
    problems.title = "Add a title.";
  } else if (raw.length > MAX_TITLE_LENGTH) {
    problems.title = `Keep the title under ${MAX_TITLE_LENGTH} characters.`;
  } else {
    const parsed = parseEventTitle(raw);
    if (
      parsed.chapter !== draft.chapter ||
      parsed.interest !== draft.interest ||
      parsed.title !== draft.title.trim()
    ) {
      problems.title =
        "The title starts with a chapter name or “Interest”. Choose those above instead, or reword the title.";
    }
  }
  const when = draftWhen(draft);
  const whenMessage = when ? whenProblem(when) : "Enter a start and end date.";
  if (whenMessage) problems.when = whenMessage;
  if (draft.location.trim().length > MAX_LOCATION_LENGTH) {
    problems.location = "That location is too long.";
  }
  if (draft.descriptionHtml.length > MAX_DESCRIPTION_LENGTH) {
    problems.description = "The description is too long for Google Calendar.";
  }
  return problems;
}

/** Only the fields that changed, each with the value the editor started from (R4.2). */
export function diffDraft(event: CalendarEvent, draft: EventDraft): EventChanges {
  const changes: EventChanges = {};
  const title = buildRawTitle(event.rawTitle, draft);
  if (title !== event.rawTitle.trim()) changes.title = { from: event.rawTitle.trim(), to: title };

  const before = whenFromEvent(event.start, event.end, event.allDay);
  const after = draftWhen(draft);
  if (after && !sameWhen(before, after)) changes.when = { from: before, to: after };

  const location = draft.location.trim();
  if (location !== (event.location ?? "")) {
    changes.location = { from: event.location ?? "", to: location };
  }
  const description = draft.descriptionHtml.trim();
  if (description !== (event.descriptionHtml ?? "")) {
    changes.description = { from: event.descriptionHtml ?? "", to: description };
  }
  return changes;
}

const FIELD_KEYS: Record<keyof EventChanges, (keyof EventDraft)[]> = {
  title: ["chapter", "interest", "title"],
  when: ["allDay", "startDate", "startTime", "endDate", "endTime"],
  location: ["location"],
  description: ["descriptionHtml"],
  // The image choice lives outside the draft; the dialog resets it.
  image: [],
};

/**
 * After a conflict (R4.4): the fields someone else changed take Google's
 * values, and the editor's other changes are kept.
 */
export function rebaseDraft(
  draft: EventDraft,
  current: CalendarEvent,
  conflicts: (keyof EventChanges)[],
): EventDraft {
  const fresh = draftFromEvent(current);
  const next: EventDraft = { ...draft };
  for (const field of conflicts) {
    for (const key of FIELD_KEYS[field])
      (next as unknown as Record<string, unknown>)[key] = fresh[key];
  }
  return next;
}
