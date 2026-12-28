/**
 * Member profiles in Neon (PRD 024, R2, R3). These functions take a database and
 * throw; server/profiles.ts wraps them with the site's failure behaviour.
 */
import { and, asc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import {
  birthdayProblem,
  birthdayValue,
  changeAllowance,
  displayNameKey,
  displayNameProblem,
  discordSlug,
  generatedSlug,
  newProfileId,
  slugCandidate,
  slugProblem,
  normalizeDisplayName,
  normalizeSlug,
  type Birthday,
  type BirthdayProblem,
  type ChangeAllowance,
  type DisplayNameProblem,
  type ProfileUpdateRequest,
  type SlugProblem,
} from "../member-calendar/profile";
import type { Db } from "./client";
import { normEmail } from "./discord-links";
import { discordLinks, memberProfileChanges, memberProfiles } from "./schema";

export interface ProfileRow {
  id: string;
  email: string;
  googleName: string;
  displayName: string | null;
  slug: string;
  customSlug: boolean;
  discordUsername: string | null;
  birthMonth: number | null;
  birthDay: number | null;
  birthYear: number | null;
}

/** The row's birthday (R5), or null when none is set. */
export const rowBirthday = (row: ProfileRow): Birthday | null =>
  row.birthMonth === null || row.birthDay === null
    ? null
    : { month: row.birthMonth, day: row.birthDay, year: row.birthYear };

const selection = {
  id: memberProfiles.id,
  email: memberProfiles.memberEmail,
  googleName: memberProfiles.googleName,
  displayName: memberProfiles.displayName,
  slug: memberProfiles.slug,
  customSlug: memberProfiles.customSlug,
  discordUsername: discordLinks.username,
  birthMonth: memberProfiles.birthMonth,
  birthDay: memberProfiles.birthDay,
  birthYear: memberProfiles.birthYear,
};

async function findWhere(db: Db, where: ReturnType<typeof eq>): Promise<ProfileRow | null> {
  const [row] = await db
    .select(selection)
    .from(memberProfiles)
    .leftJoin(discordLinks, eq(discordLinks.memberEmail, memberProfiles.memberEmail))
    .where(where)
    .limit(1);
  return row ?? null;
}

export const findProfileByEmail = (db: Db, email: string) =>
  findWhere(db, eq(memberProfiles.memberEmail, normEmail(email)));

export const findProfileBySlug = (db: Db, slug: string) =>
  findWhere(db, eq(memberProfiles.slug, normalizeSlug(slug)));

/** Postgres unique_violation, through Drizzle's wrapper (DrizzleQueryError.cause). */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  for (
    let e = error as
      { code?: unknown; cause?: unknown; constraint?: unknown; message?: unknown } | undefined;
    e;
    e = e.cause as typeof e
  ) {
    if (e.code === "23505") {
      if (!constraint) return true;
      return e.constraint === constraint || String(e.message ?? "").includes(constraint);
    }
  }
  return false;
}

/**
 * Whether `slug` is free for the profile `ownId`: no other profile has it, and
 * it isn't another member's Discord username (R3.5), so nobody can take the
 * address another member's Discord name would give them.
 */
async function slugTaken(db: Db, slug: string, ownEmail: string): Promise<boolean> {
  const [profile] = await db
    .select({ id: memberProfiles.id })
    .from(memberProfiles)
    .where(and(eq(memberProfiles.slug, slug), ne(memberProfiles.memberEmail, ownEmail)))
    .limit(1);
  if (profile) return true;
  const [discord] = await db
    .select({ email: discordLinks.memberEmail })
    .from(discordLinks)
    .where(
      and(sql`lower(${discordLinks.username}) = ${slug}`, ne(discordLinks.memberEmail, ownEmail)),
    )
    .limit(1);
  return Boolean(discord);
}

/** The first of `base`, `base-2`, `base-3`… that no other profile has (R3.2). */
async function freeDefaultSlug(db: Db, base: string, ownEmail: string): Promise<string> {
  const taken = new Set(
    (
      await db
        .select({ slug: memberProfiles.slug })
        .from(memberProfiles)
        .where(
          and(
            // Broad on purpose (LIKE's _ matches any character); exact checks follow.
            sql`${memberProfiles.slug} like ${`${base.slice(0, 20)}%`}`,
            ne(memberProfiles.memberEmail, ownEmail),
          ),
        )
    ).map((r) => r.slug),
  );
  for (let attempt = 1; ; attempt++) {
    const candidate = slugCandidate(base, attempt);
    if (!taken.has(candidate)) return candidate;
  }
}

async function linkedUsername(db: Db, email: string): Promise<string | null> {
  const [row] = await db
    .select({ username: discordLinks.username })
    .from(discordLinks)
    .where(eq(discordLinks.memberEmail, email))
    .limit(1);
  return row?.username ?? null;
}

/** `slug` is `base` or one of its numbered forms (`base-2`…), as slugCandidate makes them. */
function isOnBase(slug: string, base: string): boolean {
  const match = /^(.*)-(\d+)$/.exec(slug);
  return slug === base || (match !== null && slugCandidate(base, Number(match[2])) === slug);
}

const defaultBase = (id: string, discordUsername: string | null) =>
  discordUsername ? discordSlug(discordUsername, id) : generatedSlug(id);

async function logChange(
  db: Db,
  change: {
    profileId: string;
    field: "slug";
    oldValue: string | null;
    newValue: string | null;
    counted: boolean;
    at: Date;
  },
) {
  await db.insert(memberProfileChanges).values(change);
}

/**
 * Makes sure the member has a profile (R2.3), refreshing their Google name and,
 * while the slug follows Discord, the slug (R3.4). Called on sign-in and after
 * linking Discord. Safe to call twice at once: a lost race reads the winner.
 */
export async function ensureProfile(
  db: Db,
  input: {
    email: string;
    /** The name from a Google sign-in: refreshes google_name. */
    googleName?: string;
    /**
     * A name to use as google_name only if the profile is new: the session's
     * name, which is the effective name once a display name is set (R4.4).
     */
    newGoogleName?: string;
    discordUsername?: string | null;
  },
  now = new Date(),
): Promise<ProfileRow> {
  const email = normEmail(input.email);
  for (let attempt = 0; attempt < 5; attempt++) {
    const existing = await findProfileByEmail(db, email);
    // Not given: the member's current link, which the profile join already read.
    const discordUsername =
      input.discordUsername !== undefined
        ? input.discordUsername
        : existing
          ? existing.discordUsername
          : await linkedUsername(db, email);

    if (existing) {
      const updates: Partial<typeof memberProfiles.$inferInsert> = {};
      if (input.googleName && input.googleName !== existing.googleName) {
        updates.googleName = input.googleName;
      }
      let newSlug: string | null = null;
      if (!existing.customSlug) {
        const base = defaultBase(existing.id, discordUsername);
        // Already on this base (or its numbered form): keep it, so it doesn't churn.
        const onBase = isOnBase(existing.slug, base);
        if (!onBase) newSlug = await freeDefaultSlug(db, base, email);
      }
      if (newSlug) updates.slug = newSlug;
      if (Object.keys(updates).length === 0) return { ...existing, discordUsername };
      try {
        await db
          .update(memberProfiles)
          .set({ ...updates, updatedAt: now })
          .where(eq(memberProfiles.id, existing.id));
      } catch (error) {
        if (isUniqueViolation(error, "member_profiles_slug_key")) continue;
        throw error;
      }
      if (newSlug) {
        await logChange(db, {
          profileId: existing.id,
          field: "slug",
          oldValue: existing.slug,
          newValue: newSlug,
          counted: false,
          at: now,
        });
      }
      return { ...existing, ...updates, discordUsername } as ProfileRow;
    }

    const id = newProfileId();
    const slug = await freeDefaultSlug(db, defaultBase(id, discordUsername), email);
    try {
      const googleName = input.googleName ?? input.newGoogleName ?? "";
      await db.insert(memberProfiles).values({
        id,
        memberEmail: email,
        googleName,
        slug,
        createdAt: now,
        updatedAt: now,
      });
      return {
        id,
        email,
        googleName,
        displayName: null,
        slug,
        customSlug: false,
        discordUsername,
        birthMonth: null,
        birthDay: null,
        birthYear: null,
      };
    } catch (error) {
      // Another request made it first, or took the slug: look again.
      if (isUniqueViolation(error)) continue;
      throw error;
    }
  }
  throw new Error(`Couldn't create a profile for ${email}`);
}

/** Times of the profile's counted submissions (R2.5), oldest first. */
export async function countedSubmissions(db: Db, profileId: string): Promise<number[]> {
  const rows = await db
    .selectDistinct({ at: memberProfileChanges.at })
    .from(memberProfileChanges)
    .where(
      and(eq(memberProfileChanges.profileId, profileId), eq(memberProfileChanges.counted, true)),
    )
    .orderBy(asc(memberProfileChanges.at));
  return rows.map((r) => r.at.getTime());
}

export async function profileAllowance(db: Db, profileId: string, now = Date.now()) {
  return changeAllowance(await countedSubmissions(db, profileId), now);
}

export type ProfileUpdate =
  | { ok: true; profile: ProfileRow; changed: boolean }
  | { ok: false; error: "not_found" }
  | { ok: false; error: "slug_invalid"; problem: SlugProblem }
  | { ok: false; error: "slug_taken" }
  | { ok: false; error: "name_invalid"; problem: DisplayNameProblem }
  | { ok: false; error: "name_taken" }
  | { ok: false; error: "birthday_invalid"; problem: BirthdayProblem }
  | { ok: false; error: "change_limited"; allowance: ChangeAllowance };

type Field = "slug" | "display_name" | "birthday";
interface Change {
  field: Field;
  oldValue: string | null;
  newValue: string | null;
  /** First-time values don't count (R2.5): see updateProfile. */
  counted: boolean;
}

/**
 * One profile save (R2.5): any of slug, display name and birthday. A save that changes
 * anything counted is one submission, however many fields it changes.
 *
 * - **Slug** (R3.5, R3.6): a custom slug, or null to go back to the default.
 *   Choosing one while the address follows Discord sets an empty field, so it's
 *   free; changing or clearing a custom slug counts.
 * - **Display name** (R4): normalized (R4.1), unique among display names, case
 *   ignored (R4.2), or null to go back to the Google name (R4.6). Setting one
 *   when there was none is free; changing or clearing one counts.
 * - **Birthday** (R5): month and day, optional year, or null to remove it. The
 *   same rule: the first one is free; changing or removing it counts.
 */
export async function updateProfile(
  db: Db,
  email: string,
  update: ProfileUpdateRequest,
  now = new Date(),
): Promise<ProfileUpdate> {
  const profile = await findProfileByEmail(db, email);
  if (!profile) return { ok: false, error: "not_found" };

  const changes: Change[] = [];
  const set: Partial<typeof memberProfiles.$inferInsert> = {};
  const next: ProfileRow = { ...profile };

  if (update.slug !== undefined) {
    if (update.slug === null) {
      if (profile.customSlug) {
        next.slug = await freeDefaultSlug(
          db,
          defaultBase(profile.id, profile.discordUsername),
          profile.email,
        );
        next.customSlug = false;
      }
    } else {
      const slug = normalizeSlug(update.slug);
      if (!(profile.customSlug && slug === profile.slug)) {
        const problem = slugProblem(slug);
        if (problem) return { ok: false, error: "slug_invalid", problem };
        next.slug = slug;
        next.customSlug = true;
      }
    }
    if (next.slug !== profile.slug || next.customSlug !== profile.customSlug) {
      set.slug = next.slug;
      set.customSlug = next.customSlug;
      changes.push({
        field: "slug",
        oldValue: profile.slug,
        newValue: next.slug,
        counted: profile.customSlug,
      });
    }
  }

  if (update.displayName !== undefined) {
    // An empty field means "use my Google name".
    const value =
      update.displayName === null ? null : normalizeDisplayName(update.displayName) || null;
    if (value !== null) {
      const problem = displayNameProblem(value);
      if (problem) return { ok: false, error: "name_invalid", problem };
    }
    if (value !== profile.displayName) {
      next.displayName = value;
      set.displayName = value;
      set.displayNameKey = value === null ? null : displayNameKey(value);
      changes.push({
        field: "display_name",
        oldValue: profile.displayName,
        newValue: value,
        counted: profile.displayName !== null,
      });
    }
  }

  if (update.birthday !== undefined) {
    const value = update.birthday;
    if (value !== null) {
      const problem = birthdayProblem(value, now.getTime());
      if (problem) return { ok: false, error: "birthday_invalid", problem };
    }
    const current = rowBirthday(profile);
    const oldValue = current && birthdayValue(current);
    const newValue = value && birthdayValue(value);
    if (oldValue !== newValue) {
      next.birthMonth = set.birthMonth = value?.month ?? null;
      next.birthDay = set.birthDay = value?.day ?? null;
      next.birthYear = set.birthYear = value?.year ?? null;
      changes.push({ field: "birthday", oldValue, newValue, counted: current !== null });
    }
  }

  if (changes.length === 0) return { ok: true, profile, changed: false };

  if (changes.some((c) => c.counted)) {
    const allowance = await profileAllowance(db, profile.id, now.getTime());
    if (allowance.remaining === 0) return { ok: false, error: "change_limited", allowance };
  }
  if (set.customSlug && set.slug && (await slugTaken(db, set.slug, profile.email))) {
    return { ok: false, error: "slug_taken" };
  }
  if (set.displayNameKey && (await nameTaken(db, set.displayNameKey, profile.email))) {
    return { ok: false, error: "name_taken" };
  }

  try {
    await db
      .update(memberProfiles)
      .set({ ...set, updatedAt: now })
      .where(eq(memberProfiles.id, profile.id));
  } catch (error) {
    // Another member took it between the check and the write.
    if (isUniqueViolation(error, "member_profiles_slug_key")) {
      return { ok: false, error: "slug_taken" };
    }
    if (isUniqueViolation(error, "member_profiles_display_name_key")) {
      return { ok: false, error: "name_taken" };
    }
    throw error;
  }
  // One `at` for the whole save, so it counts once (R2.2).
  await db
    .insert(memberProfileChanges)
    .values(changes.map((c) => ({ ...c, profileId: profile.id, at: now })));
  return { ok: true, profile: next, changed: true };
}

/** Sets or clears the slug alone (R3.5, R3.6). */
export const updateSlug = (db: Db, email: string, slug: string | null, now = new Date()) =>
  updateProfile(db, email, { slug }, now);

/** Another member's display name has this key (R4.2). */
async function nameTaken(db: Db, key: string, ownEmail: string): Promise<boolean> {
  const [row] = await db
    .select({ id: memberProfiles.id })
    .from(memberProfiles)
    .where(and(eq(memberProfiles.displayNameKey, key), ne(memberProfiles.memberEmail, ownEmail)))
    .limit(1);
  return Boolean(row);
}

/** Profile addresses by normalized email, for the emails that have a profile (R9.2). */
export async function findSlugsByEmail(db: Db, emails: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(emails.map(normEmail))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ email: memberProfiles.memberEmail, slug: memberProfiles.slug })
    .from(memberProfiles)
    .where(inArray(memberProfiles.memberEmail, unique));
  return new Map(rows.map((r) => [r.email, r.slug]));
}

/** The member's effective name (R4.3), or null without a profile. */
export async function findEffectiveName(db: Db, email: string): Promise<string | null> {
  const [row] = await db
    .select({ displayName: memberProfiles.displayName, googleName: memberProfiles.googleName })
    .from(memberProfiles)
    .where(eq(memberProfiles.memberEmail, normEmail(email)))
    .limit(1);
  if (!row) return null;
  return row.displayName?.trim() || row.googleName.trim() || null;
}

/** Every profile with a birthday, for the officers' list (R5.3). */
export async function listBirthdayProfiles(db: Db): Promise<ProfileRow[]> {
  return db
    .select(selection)
    .from(memberProfiles)
    .leftJoin(discordLinks, eq(discordLinks.memberEmail, memberProfiles.memberEmail))
    .where(isNotNull(memberProfiles.birthMonth));
}
