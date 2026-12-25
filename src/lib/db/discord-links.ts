/**
 * Discord links and series subscriptions in Neon (PRD 022, R4). These functions
 * take a database and throw; discord-store.ts wraps them with the integration's
 * failure behaviour, and the backfill uses them directly.
 */
import { and, asc, eq, ne } from "drizzle-orm";
import type { Db } from "./client";
import { discordLinks, memberSeries } from "./schema";

/** Same normalization as RSVPs (logic.normalizeEmail), so emails match across tables. */
export const normEmail = (email: string) => email.trim().toLowerCase();

export interface DiscordLinkRow {
  id: string;
  username: string;
  /** ms epoch. */
  linkedAt: number;
}

export async function findDiscordLink(db: Db, email: string): Promise<DiscordLinkRow | null> {
  const [row] = await db
    .select()
    .from(discordLinks)
    .where(eq(discordLinks.memberEmail, normEmail(email)))
    .limit(1);
  return row
    ? { id: row.discordId, username: row.username, linkedAt: row.linkedAt.getTime() }
    : null;
}

/**
 * Links a Discord account to a member (PRD 010, R1.4). Another member's link to
 * the same Discord account is removed first, and the member's own earlier link
 * is replaced. Two statements: if the second fails, the other member stays
 * unlinked, which is where they'd end up anyway.
 */
export async function upsertDiscordLink(
  db: Db,
  email: string,
  link: DiscordLinkRow,
): Promise<void> {
  const memberEmail = normEmail(email);
  await db
    .delete(discordLinks)
    .where(and(eq(discordLinks.discordId, link.id), ne(discordLinks.memberEmail, memberEmail)));
  const values = {
    discordId: link.id,
    username: link.username,
    linkedAt: new Date(link.linkedAt),
  };
  await db
    .insert(discordLinks)
    .values({ memberEmail, ...values })
    .onConflictDoUpdate({ target: discordLinks.memberEmail, set: values });
}

export type BackfillLinkOutcome = "inserted" | "already-there" | "superseded";

/**
 * Backfill only: copies a Redis link without overwriting anything newer in Neon.
 * - The member already has a link in Neon (maybe re-linked since): already there.
 * - Another member has since linked that Discord account: superseded.
 */
export async function insertDiscordLinkIfAbsent(
  db: Db,
  email: string,
  link: DiscordLinkRow,
): Promise<BackfillLinkOutcome> {
  const added = await db
    .insert(discordLinks)
    .values({
      memberEmail: normEmail(email),
      discordId: link.id,
      username: link.username,
      linkedAt: new Date(link.linkedAt),
    })
    .onConflictDoNothing()
    .returning({ email: discordLinks.memberEmail });
  if (added.length > 0) return "inserted";
  return (await findDiscordLink(db, email)) ? "already-there" : "superseded";
}

export async function removeDiscordLink(db: Db, email: string): Promise<void> {
  await db.delete(discordLinks).where(eq(discordLinks.memberEmail, normEmail(email)));
}

/** Returns how many of the series were new for the member. */
export async function insertMemberSeries(
  db: Db,
  email: string,
  seriesKeys: string[],
): Promise<number> {
  if (seriesKeys.length === 0) return 0;
  const memberEmail = normEmail(email);
  const added = await db
    .insert(memberSeries)
    .values(seriesKeys.map((seriesKey) => ({ memberEmail, seriesKey })))
    .onConflictDoNothing()
    .returning({ key: memberSeries.seriesKey });
  return added.length;
}

export async function deleteMemberSeries(db: Db, email: string, seriesKey: string): Promise<void> {
  await db
    .delete(memberSeries)
    .where(
      and(eq(memberSeries.memberEmail, normEmail(email)), eq(memberSeries.seriesKey, seriesKey)),
    );
}

/** The member's series, oldest first. */
export async function listMemberSeries(db: Db, email: string): Promise<string[]> {
  const rows = await db
    .select({ key: memberSeries.seriesKey })
    .from(memberSeries)
    .where(eq(memberSeries.memberEmail, normEmail(email)))
    .orderBy(asc(memberSeries.addedAt), asc(memberSeries.seriesKey));
  return rows.map((row) => row.key);
}
