/**
 * Member profiles for the routes (PRD 024): the database calls in db/profiles.ts
 * with the site's failure behaviour. Profile writes on sign-in and linking are
 * best effort and never block them (R10.4).
 */
import { getDb, warnDb } from "../../db/client";
import { ensureProfile, profileAllowance, type ProfileRow } from "../../db/profiles";
import type { ProfileView } from "../profile";

/** Creates the profile if missing, refreshes the Google name and Discord slug. Logs and returns null on failure. */
export async function ensureMemberProfile(input: {
  email: string;
  googleName?: string;
  discordUsername?: string | null;
}): Promise<ProfileRow | null> {
  const db = getDb();
  if (!db) return null;
  try {
    return await ensureProfile(db, input);
  } catch (error) {
    warnDb("ensureMemberProfile", error);
    return null;
  }
}

/** The effective name (PRD 024, R4.3); display names arrive in phase 2. */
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
  };
  const db = getDb();
  if (own && db) view.allowance = await profileAllowance(db, row.id);
  return view;
}
