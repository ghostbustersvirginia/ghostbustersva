/**
 * Members the rename job left off an event (PRD 024, R4.5), waiting for the
 * daily cron to put them back. These take a database and throw.
 */
import { and, asc, eq, isNull } from "drizzle-orm";
import type { GoogleAttendee } from "../member-calendar/server/google-api";
import type { Db } from "./client";
import { normEmail } from "./discord-links";
import { memberRenameRepairs } from "./schema";

export type RepairOutcome = "readded" | "already_back" | "gone" | "past" | "gave_up";

export interface OpenRepair {
  id: number;
  memberEmail: string;
  eventId: string;
  attendee: GoogleAttendee;
  attempts: number;
}

/** Records one; a second for the same member and event while one is open is ignored. */
export async function insertRepair(
  db: Db,
  input: { email: string; eventId: string; attendee: GoogleAttendee; lastError?: string },
): Promise<void> {
  await db
    .insert(memberRenameRepairs)
    .values({
      memberEmail: normEmail(input.email),
      eventId: input.eventId,
      attendee: input.attendee,
      lastError: input.lastError ?? null,
    })
    .onConflictDoNothing();
}

export async function openRepairs(db: Db, limit = 50): Promise<OpenRepair[]> {
  const rows = await db
    .select({
      id: memberRenameRepairs.id,
      memberEmail: memberRenameRepairs.memberEmail,
      eventId: memberRenameRepairs.eventId,
      attendee: memberRenameRepairs.attendee,
      attempts: memberRenameRepairs.attempts,
    })
    .from(memberRenameRepairs)
    .where(isNull(memberRenameRepairs.resolvedAt))
    .orderBy(asc(memberRenameRepairs.createdAt))
    .limit(limit);
  return rows as OpenRepair[];
}

export async function resolveRepair(
  db: Db,
  id: number,
  outcome: RepairOutcome,
  now = new Date(),
): Promise<void> {
  await db
    .update(memberRenameRepairs)
    .set({ resolvedAt: now, outcome })
    .where(and(eq(memberRenameRepairs.id, id), isNull(memberRenameRepairs.resolvedAt)));
}

export async function failRepairAttempt(db: Db, id: number, attempts: number, error: string) {
  await db
    .update(memberRenameRepairs)
    .set({ attempts, lastError: error.slice(0, 500) })
    .where(eq(memberRenameRepairs.id, id));
}
