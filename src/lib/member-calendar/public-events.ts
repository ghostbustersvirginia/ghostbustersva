/**
 * Public events (PRD 023): the browser-safe half of the description format.
 *
 * A public event's description reads (R2.2):
 *
 *   <private description>
 *
 *   #public
 *   Public times: 10:00 AM - 2:00 PM
 *
 *   ----------
 *
 *   <public description>
 *
 * Parsing runs on the server (server/public-events.ts), where the sanitizer
 * can repair HTML cut part-way through. Composing needs no sanitizer, so the
 * editor (phase 2) can use it too.
 */

/** The marker line (R2.1). */
export const PUBLIC_MARKER = "#public";
/** What the site writes as the divider (R2.2); 3 or more dashes are read as one. */
export const PUBLIC_DIVIDER = "----------";
/** Starts the optional public times line (R2.3). */
export const PUBLIC_TIMES_LABEL = "Public times:";
/** Google's event colour for public events, Sage (PRD 023, R6.1). */
export const PUBLIC_COLOR_ID = "2";

/** Public start and end, as 24-hour "HH:MM" in the event's time zone. */
export interface PublicTimes {
  start: string;
  end: string;
}

export interface PublicParts {
  isPublic: boolean;
  /** Sanitized HTML before the marker. */
  privateHtml: string;
  /** Sanitized HTML of the public description; "" when there isn't one. */
  publicHtml: string;
  publicTimes: PublicTimes | null;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * One time of day: "10am", "10:30 AM", "2 p.m.", "14:00", "9". A bare hour or
 * H:MM without am/pm is read as 24-hour. Returns "HH:MM", or null.
 */
function parseTimeOfDay(text: string): string | null {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?$/i.exec(text.trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = match[2] ? Number(match[2]) : 0;
  if (minute > 59) return null;
  const meridiem = match[3]?.toLowerCase().replace(/\./g, "");
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "am" && hour === 12) hour = 0;
    if (meridiem === "pm" && hour !== 12) hour += 12;
  } else if (hour > 23) {
    return null;
  }
  return `${pad(hour)}:${pad(minute)}`;
}

const MERIDIEM = /(a\.?m\.?|p\.?m\.?)$/i;

/**
 * The value of a "Public times:" line: a start and an end separated by "-",
 * "–", "—" or "to". A start without am/pm borrows the end's when that keeps
 * it before the end, so "10-2pm" is 10 AM to 2 PM and "1-3pm" is 1 PM to 3 PM.
 * An end before the start means the next day (R2.3). Returns null if either
 * time doesn't parse or they're the same.
 */
export function parsePublicTimes(value: string): PublicTimes | null {
  const parts = value.trim().split(/\s*(?:–|—|-|\bto\b)\s*/i);
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const end = parseTimeOfDay(parts[1]);
  const endMeridiem = MERIDIEM.exec(parts[1].trim())?.[1];
  let start = parseTimeOfDay(parts[0]);
  if (endMeridiem && !MERIDIEM.test(parts[0].trim()) && Number(parts[0].split(":")[0]) <= 12) {
    const same = parseTimeOfDay(`${parts[0]}${endMeridiem}`);
    const other = parseTimeOfDay(`${parts[0]}${/^a/i.test(endMeridiem) ? "pm" : "am"}`);
    start = same && end && same < end ? same : (other ?? same);
  }
  if (!start || !end || start === end) return null;
  return { start, end };
}

/** "14:00" → "2:00 PM". */
export function formatTimeOfDay(time: string): string {
  const [hour, minute] = time.split(":").map(Number);
  const suffix = hour < 12 ? "AM" : "PM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${pad(minute)} ${suffix}`;
}

/** "10:00 AM - 2:00 PM", as the site writes it after the label. */
export function formatPublicTimes(times: PublicTimes): string {
  return `${formatTimeOfDay(times.start)} - ${formatTimeOfDay(times.end)}`;
}

/**
 * The description to save (R2.2). Not public: the private part alone. The
 * result still goes through the server's sanitizer before it's saved.
 */
export function composeDescription(parts: PublicParts): string {
  const privateHtml = parts.privateHtml.trim();
  if (!parts.isPublic) return privateHtml;
  const lines = [PUBLIC_MARKER];
  if (parts.publicTimes)
    lines.push(`${PUBLIC_TIMES_LABEL} ${formatPublicTimes(parts.publicTimes)}`);
  const block = `${lines.join("<br>")}<br><br>${PUBLIC_DIVIDER}<br><br>${parts.publicHtml.trim()}`;
  return privateHtml ? `${privateHtml}<br><br>${block}` : block;
}
