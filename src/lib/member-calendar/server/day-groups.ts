/**
 * Recognising the days of a multi-day event (PRD 017, R1).
 *
 * Organizers enter each day as its own one-off event, titled with a day
 * suffix: "Totally Rad (Saturday)", "Totally Rad (Sunday)". Days match when
 * their titles match without the suffix and they start within 6 days of each
 * other. Pure: no Redis, Google or Discord.
 */
import type { GoogleEvent } from "./google-api";
import { eventStartMs } from "./logic";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days of one event start no more than this far apart (R1.4, D6). */
export const DAY_WINDOW_MS = 6 * DAY_MS;

const WEEKDAYS = [
  "monday",
  "mon",
  "tuesday",
  "tues",
  "tue",
  "wednesday",
  "weds",
  "wed",
  "thursday",
  "thurs",
  "thur",
  "thu",
  "friday",
  "fri",
  "saturday",
  "sat",
  "sunday",
  "sun",
].join("|");

const SUFFIX = new RegExp(`\\s*\\(\\s*(?:(?:${WEEKDAYS})|day\\s*(\\d{1,2}))\\s*\\)\\s*$`, "i");

export interface DaySuffix {
  /** The title without the suffix, trimmed. */
  base: string;
  /** The suffix as written, such as "(Saturday)". */
  label: string;
}

/** Splits a trailing day suffix off a title (R1.1), or null if there isn't one. */
export function splitDaySuffix(title: string | null | undefined): DaySuffix | null {
  const text = (title ?? "").trim();
  const match = SUFFIX.exec(text);
  if (!match) return null;
  if (match[1] !== undefined && Number(match[1]) < 1) return null;
  const base = text.slice(0, match.index).trim();
  return base ? { base, label: match[0].trim() } : null;
}

/** A title as compared: case, runs of whitespace and spaces around dashes ignored (R1.3). */
export function normalizeTitle(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s*-\s*/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** A one-off, live event with a day suffix (R1.1, R1.5). */
export function isDayCandidate(event: GoogleEvent): boolean {
  return (
    !event.recurringEventId &&
    !event.recurrence?.length &&
    event.status !== "cancelled" &&
    Number.isFinite(eventStartMs(event)) &&
    splitDaySuffix(event.summary) !== null
  );
}

/** The normalized base title of a day, or null for anything else. */
export function dayGroupTitle(event: GoogleEvent): string | null {
  if (!isDayCandidate(event)) return null;
  return normalizeTitle(splitDaySuffix(event.summary)!.base);
}

/** Whether two events are days of the same multi-day event (R1.4). */
export function sameMultiDay(a: GoogleEvent, b: GoogleEvent): boolean {
  const title = dayGroupTitle(a);
  if (!title || title !== dayGroupTitle(b)) return false;
  return Math.abs(eventStartMs(a) - eventStartMs(b)) <= DAY_WINDOW_MS;
}

/**
 * Groups the day candidates among `events` into multi-day events, soonest
 * first. Days chain: a day within 6 days of any day in a group joins it.
 * Events that aren't candidates are left out; a lone day is a group of one.
 */
export function groupDays(events: GoogleEvent[]): GoogleEvent[][] {
  const days = events.filter(isDayCandidate).sort((a, b) => eventStartMs(a) - eventStartMs(b));
  const groups: GoogleEvent[][] = [];
  for (const day of days) {
    const group = groups.find((g) => g.some((other) => sameMultiDay(day, other)));
    if (group) group.push(day);
    else groups.push([day]);
  }
  return groups;
}

export interface ThreadCandidate {
  /** The record's key: the owner day's event ID. */
  key: string;
  threadId: string;
  /** ms epoch; 0 when unknown. */
  createdAt: number;
}

/**
 * The thread a group keeps when its days have more than one (R6.1): an Apollo
 * thread linked from a day's description, else the oldest. Ties go to the
 * lower key, so the choice is stable.
 */
export function chooseKeptThread<T extends ThreadCandidate>(
  threads: T[],
  apolloThreadIds: ReadonlySet<string>,
): T {
  const order = (a: T, b: T) => a.createdAt - b.createdAt || (a.key < b.key ? -1 : 1);
  const apollo = threads.filter((t) => apolloThreadIds.has(t.threadId)).sort(order);
  return apollo[0] ?? [...threads].sort(order)[0];
}
