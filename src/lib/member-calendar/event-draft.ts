/**
 * The event editor's draft model (PRD 018, R2, R9). Browser-safe: used by the
 * dialog to build changes, and by the server to validate and compare them.
 *
 * Dates and times are Eastern wall-clock values, as members see them. An
 * all-day event's end date is inclusive in the draft and exclusive in Google.
 */
import { Temporal } from "temporal-polyfill";
import { chapterPrefixText, getChapter, parseEventTitle, type ChapterKey } from "./chapters";
import { splitDaySuffix } from "./day-suffix";
import { composeDescription, type PublicTimes } from "./public-events";
import type { CalendarEvent, EventChanges, EventCreateRequest, EventWhen } from "./types";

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
  /** The private description (PRD 023, R2.6). */
  descriptionHtml: string;
  /** Public event (PRD 023, R4.1). Never saved for an Interest event (R4.10). */
  isPublic: boolean;
  /** The public description; kept while Public is off, until the dialog closes (R4.2). */
  publicHtml: string;
  /** HH:mm public times, or "" (R4.9). */
  publicStartTime: string;
  publicEndTime: string;
}

/* --- New event IDs (PRD 019, R3.6) -------------------------------------- */

const EVENT_ID = /^[a-v0-9]{32}$/;

/**
 * An ID for a new event, made once per form so a repeated request finds the
 * first event instead of making a second. Google takes a–v and 0–9; a UUID's
 * hex digits fit.
 */
export function newEventId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

export function isEventId(value: string): boolean {
  return EVENT_ID.test(value);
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
    isPublic: event.isPublic,
    publicHtml: event.publicDescriptionHtml ?? "",
    publicStartTime: event.publicTimes?.start ?? "",
    publicEndTime: event.publicTimes?.end ?? "",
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

/**
 * The event a new-event form starts from (PRD 019, R2.3): no title, General,
 * tomorrow from 6:00 to 8:00 PM Eastern. `id` is the form's event ID (R3.6).
 */
export function blankEvent(id: string, now: Date = new Date()): CalendarEvent {
  const tomorrow = Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .toZonedDateTimeISO(EVENT_TIME_ZONE)
    .toPlainDate()
    .add({ days: 1 })
    .toString();
  return {
    id,
    recurringEventId: null,
    title: "",
    rawTitle: "",
    chapter: null,
    interest: false,
    start: `${tomorrow}T18:00:00`,
    end: `${tomorrow}T20:00:00`,
    allDay: false,
    location: null,
    mapQuery: null,
    mapLabel: null,
    mapUrl: null,
    image: null,
    descriptionHtml: null,
    isPublic: false,
    publicDescriptionHtml: null,
    publicTimes: null,
    htmlLink: null,
    myStatus: null,
    counts: { yes: 0, maybe: 0, no: 0 },
    attendees: [],
    changedSinceRsvp: false,
    rsvpAllowed: false,
    rsvpBlockedReason: null,
    organizedBySite: true,
    discordThreadUrl: null,
  };
}

/* --- Public events (PRD 023, R4) ---------------------------------------- */

/** Whether the draft saves as public: Public on, and not an Interest event (R4.10). */
export function draftIsPublic(draft: Pick<EventDraft, "isPublic" | "interest">): boolean {
  return draft.isPublic && !draft.interest;
}

/** The draft's public times, if both are set; all-day events have none (R4.9). */
export function draftPublicTimes(draft: EventDraft): PublicTimes | null {
  if (draft.allDay || !draft.publicStartTime || !draft.publicEndTime) return null;
  return { start: draft.publicStartTime, end: draft.publicEndTime };
}

/** The whole description the draft saves: private part, then the public block (R4.3). */
export function draftDescription(draft: EventDraft): string {
  const isPublic = draftIsPublic(draft);
  return composeDescription({
    privateHtml: draft.descriptionHtml,
    isPublic,
    publicHtml: isPublic ? draft.publicHtml : "",
    publicTimes: isPublic ? draftPublicTimes(draft) : null,
  });
}

/** The event's description as the editor started from it, built the same way. */
export function eventDescription(
  event: Pick<
    CalendarEvent,
    "descriptionHtml" | "isPublic" | "publicDescriptionHtml" | "publicTimes"
  >,
): string {
  return composeDescription({
    privateHtml: event.descriptionHtml ?? "",
    isPublic: event.isPublic,
    publicHtml: event.publicDescriptionHtml ?? "",
    publicTimes: event.publicTimes,
  });
}

/** Text with the tags removed, to check a rich-text field isn't empty. */
function hasText(html: string): boolean {
  return html.replace(/<[^>]*>|&nbsp;|&#160;/gi, "").trim().length > 0;
}

/** Why the draft's public times can't be saved, or null (R4.9). */
export function publicTimesProblem(draft: EventDraft): string | null {
  if (draft.allDay || !draftIsPublic(draft)) return null;
  const start = draft.publicStartTime;
  const end = draft.publicEndTime;
  if (!start && !end) return null;
  if (!start || !end) return "Enter both public times, or neither.";
  if (start === end) return "The public end has to be after the public start.";
  const eventStart = plainDateTime(`${draft.startDate}T${draft.startTime}`);
  const eventEnd = plainDateTime(`${draft.endDate}T${draft.endTime}`);
  if (!eventStart || !eventEnd) return null;
  // Public times are on the event's start date; an end before the start is the next day.
  let publicStart = plainDateTime(`${draft.startDate}T${start}`);
  let publicEnd = plainDateTime(`${draft.startDate}T${end}`);
  if (!publicStart || !publicEnd) return "Enter both public times, or neither.";
  if (Temporal.PlainDateTime.compare(publicStart, eventStart) < 0) {
    publicStart = publicStart.add({ days: 1 });
    publicEnd = publicEnd.add({ days: 1 });
  }
  if (Temporal.PlainDateTime.compare(publicEnd, publicStart) <= 0) {
    publicEnd = publicEnd.add({ days: 1 });
  }
  if (
    Temporal.PlainDateTime.compare(publicStart, eventStart) < 0 ||
    Temporal.PlainDateTime.compare(publicEnd, eventEnd) > 0
  ) {
    return "Public times must be within the event's times.";
  }
  return null;
}

/** The create request for a filled-in form (PRD 019, R3.2), or null if a date is missing. */
export function createRequestFromDraft(
  id: string,
  draft: EventDraft,
  image: boolean,
): EventCreateRequest | null {
  const when = draftWhen(draft);
  if (!when) return null;
  return {
    eventId: id,
    title: buildRawTitle("", draft),
    when,
    location: draft.location.trim(),
    description: draftDescription(draft),
    image,
  };
}

/* --- Multi-day events (PRD 019, R5) ------------------------------------- */

/** The most days one new event can have (R5.5). */
export const MAX_EVENT_DAYS = 14;
/** Up to a week, each day's weekday is unique; longer events use "Day N" (R5.2). */
const MAX_WEEKDAY_LABELS = 7;

const WEEKDAY_NAMES = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

export interface PlannedDay {
  /** The title with its day suffix, such as "Picnic (Saturday)"; the title alone for one day. */
  title: string;
  when: EventWhen;
}

/** The dates from `first` to `last`, inclusive. */
function datesBetween(first: string, last: string): string[] {
  const dates: string[] = [];
  for (
    let d = Temporal.PlainDate.from(first);
    Temporal.PlainDate.compare(d, Temporal.PlainDate.from(last)) <= 0;
    d = d.add({ days: 1 })
  ) {
    dates.push(d.toString());
    if (dates.length > MAX_EVENT_DAYS) break;
  }
  return dates;
}

/**
 * The events a new event becomes (R5.1): one per day, each with the same
 * hours, titled with a day suffix (PRD 017, R1.1). An event on one date, or a
 * timed one ending at or before its start time (overnight), stays one event.
 * Assumes `when` is valid; stops counting past MAX_EVENT_DAYS + 1 days.
 */
export function planEventDays(title: string, when: EventWhen): PlannedDay[] {
  let dates: string[];
  if (when.allDay) {
    dates = datesBetween(when.startDate, addDays(when.endDate, -1));
  } else {
    const startTime = when.start.slice(11);
    const endTime = when.end.slice(11);
    dates = endTime > startTime ? datesBetween(when.start.slice(0, 10), when.end.slice(0, 10)) : [];
  }
  if (dates.length <= 1) return [{ title, when }];
  const weekdays = dates.length <= MAX_WEEKDAY_LABELS;
  return dates.map((date, i) => ({
    title: `${title} (${weekdays ? WEEKDAY_NAMES[Temporal.PlainDate.from(date).dayOfWeek - 1] : `Day ${i + 1}`})`,
    when: when.allDay
      ? { allDay: true, startDate: date, endDate: addDays(date, 1) }
      : {
          allDay: false,
          start: `${date}T${when.start.slice(11)}`,
          end: `${date}T${when.end.slice(11)}`,
        },
  }));
}

/** Why a new event can't be split into days, or null (R5.5). */
export function multiDayProblem(
  title: string,
  when: EventWhen,
): { field: "title" | "when"; message: string } | null {
  const days = planEventDays(title.trim(), when);
  if (days.length > MAX_EVENT_DAYS) {
    return {
      field: "when",
      message: `An event can be at most ${MAX_EVENT_DAYS} days. Add longer ones in Google Calendar.`,
    };
  }
  if (days.length === 1) return null;
  if (splitDaySuffix(title)) {
    return {
      field: "title",
      message: "Leave the day off the title. Each day's event gets its own, such as “(Saturday)”.",
    };
  }
  if (days.some((day) => day.title.length > MAX_TITLE_LENGTH)) {
    return {
      field: "title",
      message: `Keep the title under ${MAX_TITLE_LENGTH} characters with the day added.`,
    };
  }
  return null;
}

/** Day `index`'s event ID: the form's ID for the first day, then two digits added (R5.6). */
export function dayEventId(eventId: string, index: number): string {
  return index === 0 ? eventId : `${eventId}${String(index + 1).padStart(2, "0")}`;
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

export type DraftProblems = Partial<
  Record<
    "title" | "when" | "location" | "description" | "publicDescription" | "publicTimes",
    string
  >
>;

/**
 * Messages to show next to fields; empty when the draft can be saved. A new
 * event (`creating`) also can't break the multi-day rules (PRD 019, R5.5).
 */
export function validateDraft(
  event: CalendarEvent,
  draft: EventDraft,
  creating = false,
): DraftProblems {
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
  if (draftDescription(draft).length > MAX_DESCRIPTION_LENGTH) {
    problems.description = draftIsPublic(draft)
      ? "The description and public description are too long for Google Calendar together."
      : "The description is too long for Google Calendar.";
  }
  if (draftIsPublic(draft) && !hasText(draft.publicHtml)) {
    problems.publicDescription = "Required for public events.";
  }
  const timesMessage = publicTimesProblem(draft);
  if (timesMessage) problems.publicTimes = timesMessage;
  if (creating && when && !problems.when && !problems.title) {
    const multiDay = multiDayProblem(raw, when);
    if (multiDay) problems[multiDay.field] = multiDay.message;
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
  // The whole description, public block included (PRD 023, R4.3).
  const from = eventDescription(event);
  const to = draftDescription(draft);
  if (to !== from) changes.description = { from, to };
  return changes;
}

const FIELD_KEYS: Record<keyof EventChanges, (keyof EventDraft)[]> = {
  title: ["chapter", "interest", "title"],
  when: ["allDay", "startDate", "startTime", "endDate", "endTime"],
  location: ["location"],
  description: ["descriptionHtml", "isPublic", "publicHtml", "publicStartTime", "publicEndTime"],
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
