/**
 * Day suffixes on the titles of multi-day events (PRD 017, R1.1):
 * "Totally Rad (Saturday)", "Totally Rad (Day 2)". Browser-safe.
 */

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

/** Days of one event start no more than 6 days apart (PRD 017, R1.4). */
const DAY_WINDOW_MS = 6 * 24 * 60 * 60 * 1000;

function normalizeBase(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s*-\s*/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * How many days `event`'s multi-day group has among `events`, by the same
 * rules as the server's day groups (PRD 017, R1): one-off events whose titles
 * match without the day suffix, chained within 6 days. 1 for anything else.
 * Browser-safe, for the editor's "applies to all N days" (PRD 023, R4.5).
 */
export function dayGroupSize(
  event: { id: string; rawTitle: string; start: string; recurringEventId: string | null },
  events: { id: string; rawTitle: string; start: string; recurringEventId: string | null }[],
): number {
  const keyOf = (e: typeof event) => {
    if (e.recurringEventId) return null;
    const suffix = splitDaySuffix(e.rawTitle);
    return suffix ? normalizeBase(suffix.base) : null;
  };
  const key = keyOf(event);
  if (!key) return 1;
  const days = [event, ...events.filter((e) => e.id !== event.id && keyOf(e) === key)]
    .map((e) => ({ id: e.id, ms: Date.parse(e.start) }))
    .filter((d) => Number.isFinite(d.ms))
    .sort((a, b) => a.ms - b.ms);
  // Walk out from the event while each next day is within the window of the last.
  const at = days.findIndex((d) => d.id === event.id);
  if (at < 0) return 1;
  let first = at;
  while (first > 0 && days[first].ms - days[first - 1].ms <= DAY_WINDOW_MS) first--;
  let last = at;
  while (last < days.length - 1 && days[last + 1].ms - days[last].ms <= DAY_WINDOW_MS) last++;
  return last - first + 1;
}
