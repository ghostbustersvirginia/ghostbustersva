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
