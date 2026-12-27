/**
 * Member profiles for the routes (PRD 024): the database calls in db/profiles.ts
 * with the site's failure behaviour. Profile writes on sign-in and linking are
 * best effort and never block them (R10.4).
 */
import { attendedCount } from "../../db/attendance";
import { getDb, warnDb } from "../../db/client";
import {
  ensureProfile,
  findEffectiveName,
  findSlugsByEmail,
  profileAllowance,
  rowBirthday,
  type ProfileRow,
} from "../../db/profiles";
import {
  clubDate,
  formatBirthday,
  nextBirthday,
  profileUrl,
  type BirthdayEntry,
  type ProfileView,
} from "../profile";
import { csvCell } from "./logic";

/** Creates the profile if missing, refreshes the Google name and Discord slug. Logs and returns null on failure. */
export async function ensureMemberProfile(
  input: Parameters<typeof ensureProfile>[1],
): Promise<ProfileRow | null> {
  const db = getDb();
  if (!db) return null;
  try {
    return await ensureProfile(db, input);
  } catch (error) {
    warnDb("ensureMemberProfile", error);
    return null;
  }
}

/**
 * The member's effective name from Neon (R4.3, R4.4), or null without a
 * profile or when the lookup fails, so callers keep the name they have.
 */
export async function lookupEffectiveName(email: string): Promise<string | null> {
  try {
    const db = getDb();
    return db ? await findEffectiveName(db, email) : null;
  } catch (error) {
    warnDb("lookupEffectiveName", error);
    return null;
  }
}

/**
 * Profile addresses for attendee links (R9.2). Best effort: an empty map
 * without a database or when the lookup fails, so names just aren't linked.
 */
export async function lookupProfileSlugs(emails: string[]): Promise<Map<string, string>> {
  try {
    const db = getDb();
    return db ? await findSlugsByEmail(db, emails) : new Map();
  } catch (error) {
    warnDb("lookupProfileSlugs", error);
    return new Map();
  }
}

/** The effective name (PRD 024, R4.3): the display name, else the Google name. */
export const effectiveName = (row: Pick<ProfileRow, "displayName" | "googleName">) =>
  row.displayName?.trim() || row.googleName.trim() || "Member";

export async function toProfileView(row: ProfileRow, viewerEmail: string): Promise<ProfileView> {
  const own = row.email === viewerEmail.trim().toLowerCase();
  const view: ProfileView = {
    id: row.id,
    slug: row.slug,
    customSlug: row.customSlug,
    name: effectiveName(row),
    discordUsername: row.discordUsername,
    own,
    birthday: null,
    attended: null,
  };
  const db = getDb();
  if (db) {
    try {
      view.attended = await attendedCount(db, row.email);
    } catch (error) {
      warnDb("attendedCount", error);
    }
  }
  const birthday = rowBirthday(row);
  // The year is the member's own (R5.1).
  if (birthday) view.birthday = own ? birthday : { ...birthday, year: null };
  if (own) {
    view.displayName = row.displayName;
    view.googleName = row.googleName;
    if (db) view.allowance = await profileAllowance(db, row.id);
  }
  return view;
}

/**
 * The officers' birthday list (R5.3): by upcoming birthday, today's first,
 * then by name. Shows the age the member turns, never the year.
 */
export function birthdayEntries(rows: ProfileRow[], now = Date.now()): BirthdayEntry[] {
  const today = clubDate(now);
  const entries: BirthdayEntry[] = [];
  for (const row of rows) {
    const birthday = rowBirthday(row);
    if (!birthday) continue;
    const { date, daysAway, age } = nextBirthday(birthday, today);
    entries.push({
      slug: row.slug,
      name: effectiveName(row),
      discordUsername: row.discordUsername,
      month: birthday.month,
      day: birthday.day,
      date,
      daysAway,
      age,
    });
  }
  return entries.sort((a, b) => a.daysAway - b.daysAway || a.name.localeCompare(b.name));
}

export const BIRTHDAY_CSV_COLUMNS = [
  "Next birthday",
  "Birthday",
  "Name",
  "Discord username",
  "Turns",
  "Profile",
];

/** The officers' list as CSV (R5.3), in the list's order. */
export function birthdaysToCsv(entries: BirthdayEntry[], origin: string): string {
  const rows = [BIRTHDAY_CSV_COLUMNS.join(",")];
  for (const e of entries) {
    rows.push(
      [
        csvCell(e.date),
        csvCell(formatBirthday(e)),
        csvCell(e.name),
        csvCell(e.discordUsername),
        csvCell(e.age),
        csvCell(`${origin}${profileUrl(e.slug)}`),
      ].join(","),
    );
  }
  return `${rows.join("\r\n")}\r\n`;
}
