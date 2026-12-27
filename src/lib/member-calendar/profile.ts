/**
 * Member profile rules shared by the browser and the server (PRD 024): profile
 * IDs, addresses (slugs, R3) and the change limit (R2.5).
 */

/** Profile pages live under this path (R3.1). */
export const PROFILE_PATH = "/members/u";

export const profileUrl = (slug: string) => `${PROFILE_PATH}/${encodeURIComponent(slug)}`;

/* --- Profile IDs (R2.1) --------------------------------------------------- */

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
export const PROFILE_ID_LENGTH = 10;

/** 10 random base32 characters: 50 bits, made once per member and never reused. */
export function newProfileId(): string {
  const bytes = new Uint8Array(PROFILE_ID_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => BASE32[b % 32]).join("");
}

/* --- Slugs (R3) ----------------------------------------------------------- */

export const SLUG_MIN = 3;
export const SLUG_MAX = 32;

/** Words that can't be addresses (R3.5); `me` is the member's own profile (R3.1). */
export const RESERVED_SLUGS = new Set(["me", "edit", "new", "admin", "officers", "settings"]);
const GENERATED_PREFIX = "member-";

export type SlugProblem =
  "too_short" | "too_long" | "characters" | "edges" | "punctuation" | "reserved";

export const SLUG_PROBLEMS: Record<SlugProblem, string> = {
  too_short: `Use at least ${SLUG_MIN} characters.`,
  too_long: `Use at most ${SLUG_MAX} characters.`,
  characters: "Use only letters, numbers, hyphens (-), underscores (_) and periods (.).",
  edges: "Start and end with a letter or number.",
  punctuation: "Don't put two punctuation characters next to each other.",
  reserved: "That address is reserved. Choose another.",
};

/** Lowercased and trimmed, the form a custom slug is checked and stored in (R3.5). */
export const normalizeSlug = (input: string) => input.trim().toLowerCase();

/** Checks a normalized custom slug against R3.5. Null when it's allowed. */
export function slugProblem(slug: string): SlugProblem | null {
  if (slug.length < SLUG_MIN) return "too_short";
  if (slug.length > SLUG_MAX) return "too_long";
  if (!/^[a-z0-9._-]+$/.test(slug)) return "characters";
  if (!/^[a-z0-9]/.test(slug) || !/[a-z0-9]$/.test(slug)) return "edges";
  if (/[._-]{2}/.test(slug)) return "punctuation";
  if (RESERVED_SLUGS.has(slug) || slug.startsWith(GENERATED_PREFIX)) return "reserved";
  return null;
}

/** The slug of a member without Discord (R3.3). */
export const generatedSlug = (profileId: string) => `${GENERATED_PREFIX}${profileId}`;

/**
 * The slug a Discord username gives (R3.2): lowercased. Discord usernames are
 * 2–32 of `a–z 0–9 _ .`, so they're URL safe. One that isn't (an old account,
 * or a reserved word) falls back to the generated slug.
 */
export function discordSlug(username: string, profileId: string): string {
  const slug = username.trim().toLowerCase();
  const usable =
    /^[a-z0-9._-]{2,32}$/.test(slug) &&
    !RESERVED_SLUGS.has(slug) &&
    !slug.startsWith(GENERATED_PREFIX);
  return usable ? slug : generatedSlug(profileId);
}

/** `base`, then `base-2`, `base-3`… (R3.2), kept within SLUG_MAX. */
export function slugCandidate(base: string, attempt: number): string {
  if (attempt <= 1) return base;
  const suffix = `-${attempt}`;
  return `${base.slice(0, SLUG_MAX - suffix.length)}${suffix}`;
}

/* --- Display names (R4) --------------------------------------------------- */

export const DISPLAY_NAME_MIN = 2;
export const DISPLAY_NAME_MAX = 60;

export type DisplayNameProblem = "too_short" | "too_long" | "characters" | "no_letters";

export const DISPLAY_NAME_PROBLEMS: Record<DisplayNameProblem, string> = {
  too_short: `Use at least ${DISPLAY_NAME_MIN} characters.`,
  too_long: `Use at most ${DISPLAY_NAME_MAX} characters.`,
  characters: "Remove control or invisible characters.",
  no_letters: "Include at least one letter or number.",
};

/**
 * R4.1: Unicode NFC, every run of whitespace (non-breaking spaces included) to
 * one space, trimmed.
 */
export const normalizeDisplayName = (input: string) =>
  input.normalize("NFC").replace(/\s+/gu, " ").trim();

/** The unique key (R4.2): the normalized name, lowercased. */
export const displayNameKey = (normalized: string) => normalized.toLocaleLowerCase("en-US");

/** Checks a normalized display name against R4.1. Null when it's allowed. */
export function displayNameProblem(name: string): DisplayNameProblem | null {
  const length = [...name].length;
  if (length < DISPLAY_NAME_MIN) return "too_short";
  if (length > DISPLAY_NAME_MAX) return "too_long";
  // Control and format characters (zero-width spaces, direction marks…).
  if (/[\p{Cc}\p{Cf}]/u.test(name)) return "characters";
  if (!/[\p{L}\p{N}]/u.test(name)) return "no_letters";
  return null;
}

/* --- Change limit (R2.5) -------------------------------------------------- */

export const CHANGE_ALLOWANCE = 3;
export const CHANGE_LOCK_DAYS = 7;
export const PROFILE_TIME_ZONE = "America/New_York";

export interface ChangeAllowance {
  /** Submissions left before the lock. */
  remaining: number;
  /** ISO time submissions reopen, while locked; null when open. */
  reopensAt: string | null;
}

/** YYYY-MM-DD of `ms` in America/New_York. */
export function clubDate(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: PROFILE_TIME_ZONE }).format(new Date(ms));
}

/** The UTC instant of midnight America/New_York on a YYYY-MM-DD date. */
export function clubMidnight(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d);
  // The zone's offset at that moment; New York changes offset at 2am, never midnight.
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PROFILE_TIME_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(utcMidnight));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asIfUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return utcMidnight + (utcMidnight - asIfUtc);
}

/** Midnight America/New_York, `days` calendar days after the day `ms` falls on. */
function clubMidnightAfter(ms: number, days: number): number {
  const [y, m, d] = clubDate(ms).split("-").map(Number);
  const later = new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  return clubMidnight(later);
}

/**
 * R2.5: a member has 3 submissions, on any days. The third closes submissions
 * until midnight Eastern, 7 days after the day it was made; then there are 3
 * again. `submissions` are the times of counted submissions, in any order.
 */
export function changeAllowance(submissions: number[], now = Date.now()): ChangeAllowance {
  let remaining = CHANGE_ALLOWANCE;
  let reopensAt: number | null = null;
  for (const at of [...submissions].sort((a, b) => a - b)) {
    if (reopensAt !== null && at >= reopensAt) {
      remaining = CHANGE_ALLOWANCE;
      reopensAt = null;
    }
    remaining = Math.max(0, remaining - 1);
    if (remaining === 0 && reopensAt === null) reopensAt = clubMidnightAfter(at, CHANGE_LOCK_DAYS);
  }
  if (reopensAt !== null && now >= reopensAt)
    return { remaining: CHANGE_ALLOWANCE, reopensAt: null };
  return { remaining, reopensAt: reopensAt === null ? null : new Date(reopensAt).toISOString() };
}

/* --- Birthdays (R5) ------------------------------------------------------- */

/** Month and day; the year is optional, and only its owner ever sees it (R5.1). */
export interface Birthday {
  month: number;
  day: number;
  year: number | null;
}

export const BIRTH_YEAR_MIN = 1900;

export const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** Days in each month, Feb 29 included (R2.1). */
export const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export type BirthdayProblem = "month" | "day" | "year";

export const BIRTHDAY_PROBLEMS: Record<BirthdayProblem, string> = {
  month: "Choose a month.",
  day: "That day isn't in that month.",
  year: `Use a year from ${BIRTH_YEAR_MIN} to this year, or leave it empty.`,
};

const isLeapYear = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Checks a birthday against R2.1. Null when it's allowed. */
export function birthdayProblem(b: Birthday, now = Date.now()): BirthdayProblem | null {
  if (!Number.isInteger(b.month) || b.month < 1 || b.month > 12) return "month";
  if (!Number.isInteger(b.day) || b.day < 1 || b.day > DAYS_IN_MONTH[b.month - 1]) return "day";
  if (b.year === null) return null;
  const today = clubDate(now);
  if (!Number.isInteger(b.year) || b.year < BIRTH_YEAR_MIN) return "year";
  if (b.month === 2 && b.day === 29 && !isLeapYear(b.year)) return "day";
  // Not after today.
  if (`${b.year}-${pad2(b.month)}-${pad2(b.day)}` > today) return "year";
  return null;
}

/** How a birthday is written in the change log: `YYYY-MM-DD`, or `--MM-DD` without a year (ISO 8601). */
export const birthdayValue = (b: Birthday) =>
  `${b.year === null ? "-" : b.year}-${pad2(b.month)}-${pad2(b.day)}`;

/** "March 6" (R5.1: never the year). */
export const formatBirthday = (b: Pick<Birthday, "month" | "day">) =>
  `${MONTH_NAMES[b.month - 1]} ${b.day}`;

/**
 * The next time the birthday comes round, from `today` (YYYY-MM-DD, Eastern):
 * today counts. Feb 29 falls on Feb 28 in other years (R5.3). `age` is the age
 * the member turns that day, when the year is set.
 */
export function nextBirthday(
  b: Birthday,
  today: string,
): { date: string; daysAway: number; age: number | null } {
  const [y] = today.split("-").map(Number);
  const on = (year: number) => {
    const day = b.month === 2 && b.day === 29 && !isLeapYear(year) ? 28 : b.day;
    return `${year}-${pad2(b.month)}-${pad2(day)}`;
  };
  const year = on(y) >= today ? y : y + 1;
  const date = on(year);
  const daysAway = Math.round((Date.parse(date) - Date.parse(today)) / 86_400_000);
  return { date, daysAway, age: b.year === null ? null : year - b.year };
}

/** One row of the officers' birthday list (R5.3). */
export interface BirthdayEntry {
  slug: string;
  name: string;
  discordUsername: string | null;
  month: number;
  day: number;
  /** The next birthday, YYYY-MM-DD. */
  date: string;
  /** 0 is today. */
  daysAway: number;
  /** The age the member turns, when they gave a year. */
  age: number | null;
}

export interface BirthdaysResponse {
  ok: true;
  /** Today, YYYY-MM-DD in America/New_York. */
  today: string;
  /** By upcoming birthday, today's first. */
  birthdays: BirthdayEntry[];
}

export const BIRTHDAYS_PATH = "/members/birthdays";

/* --- What the API returns (R10) ------------------------------------------- */

export interface ProfileView {
  /** The stable profile ID (R2.1). */
  id: string;
  slug: string;
  /** Whether the member chose the slug (false: it follows Discord, R3.4). */
  customSlug: boolean;
  /** The effective name (R4.3): the display name, else the Google name. */
  name: string;
  /** Own profile only: the chosen display name, or null when using the Google name. */
  displayName?: string | null;
  /** Own profile only: the Google name, shown as the fallback. */
  googleName?: string;
  discordUsername: string | null;
  /** The signed-in member's own profile: the page offers Edit. */
  own: boolean;
  /** Own profile only. */
  allowance?: ChangeAllowance;
  /** Month and day, if set. `year` is null except on the member's own profile (R5.1). */
  birthday: Birthday | null;
  /** Events attended (R7.8), or null when it couldn't be counted. */
  attended: number | null;
}

export type ProfileResponse = { ok: true; profile: ProfileView };

/** One save (R2.5): only the fields present change. */
export interface ProfileUpdateRequest {
  /** A new custom slug, or null to go back to the Discord username (R3.6). */
  slug?: string | null;
  /** A display name, or null to go back to the Google name (R4.6). */
  displayName?: string | null;
  /** A birthday, or null to remove it (R5). */
  birthday?: Birthday | null;
}
