/**
 * Puts back members the rename job left off an event (PRD 024, R4.5). The
 * rename takes a member off an event and adds them back renamed; when adding
 * them back fails every time, it records the member's attendee entry, and the
 * daily cron runs repairRenames to add them back with it.
 *
 * Each repair is one write under the sync lock, with sendUpdates=none, like
 * the rename. The member is put back with their current name.
 */
import { getDb, warnDb } from "../../db/client";
import {
  failRepairAttempt,
  insertRepair,
  openRepairs,
  resolveRepair,
  type OpenRepair,
  type RepairOutcome,
} from "../../db/rename-repairs";
import { memberEnv } from "./env";
import { getCalendarEvent, patchEventAttendees, type GoogleAttendee } from "./google-api";
import { normalizeEmail } from "./logic";
import { lookupEffectiveName } from "./profiles";
import { rsvpEventFacts } from "./rsvp-record";
import { withSyncLock } from "./store";

/** A week of daily tries, then it's left to an officer. */
export const REPAIR_MAX_ATTEMPTS = 7;

/**
 * Records a member to put back. True when it's recorded; false (logged) when
 * it couldn't be, so the caller's log is the only record.
 */
export async function recordRenameRepair(input: {
  email: string;
  eventId: string;
  attendee: GoogleAttendee;
  lastError?: string;
}): Promise<boolean> {
  try {
    const db = getDb();
    if (!db) return false;
    await insertRepair(db, input);
    return true;
  } catch (error) {
    warnDb("recordRenameRepair", error);
    return false;
  }
}

export interface RepairSummary {
  readded: number;
  resolved: number;
  failed: number;
  gaveUp: number;
}

type Attempt = { outcome: RepairOutcome } | { error: string };

/** One repair; the caller holds the sync lock. */
async function repairOne(repair: OpenRepair, now: number): Promise<Attempt> {
  const calendarId = memberEnv.calendarId();
  const event = await getCalendarEvent(calendarId, repair.eventId, { includeCancelled: true });
  if (!event || event.status === "cancelled") return { outcome: "gone" };
  const facts = rsvpEventFacts(event);
  if (facts && facts.end.getTime() <= now) return { outcome: "past" };

  const email = normalizeEmail(repair.memberEmail);
  const attendees = event.attendees ?? [];
  // Back already: an RSVP since, or someone added them by hand.
  if (attendees.some((a) => normalizeEmail(a.email) === email)) return { outcome: "already_back" };
  if (!event.etag) return { error: "no etag" };

  const name = (await lookupEffectiveName(email)) ?? repair.attendee.displayName;
  const attendee: GoogleAttendee = { ...repair.attendee, ...(name ? { displayName: name } : {}) };
  try {
    await patchEventAttendees(calendarId, event.id, event.etag, [...attendees, attendee], "none");
    return { outcome: "readded" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The daily pass (R4.5): every open repair, oldest first. */
export async function repairRenames(now = Date.now()): Promise<RepairSummary> {
  const summary: RepairSummary = { readded: 0, resolved: 0, failed: 0, gaveUp: 0 };
  const db = getDb();
  if (!db) return summary;
  for (const repair of await openRepairs(db)) {
    let attempt: Attempt;
    try {
      attempt = await withSyncLock(() => repairOne(repair, now));
    } catch (error) {
      attempt = { error: error instanceof Error ? error.message : String(error) };
    }
    if ("outcome" in attempt) {
      await resolveRepair(db, repair.id, attempt.outcome, new Date(now));
      if (attempt.outcome === "readded") {
        summary.readded++;
        console.log(`[profile] put ${repair.memberEmail} back on ${repair.eventId}`);
      } else {
        summary.resolved++;
      }
      continue;
    }
    const attempts = repair.attempts + 1;
    await failRepairAttempt(db, repair.id, attempts, attempt.error);
    if (attempts >= REPAIR_MAX_ATTEMPTS) {
      await resolveRepair(db, repair.id, "gave_up", new Date(now));
      summary.gaveUp++;
      console.error(
        `[profile] gave up putting ${repair.memberEmail} back on ${repair.eventId} after ` +
          `${attempts} tries. Add them back with status ` +
          `${repair.attendee.responseStatus ?? "needsAction"}. Last error: ${attempt.error}`,
      );
    } else {
      summary.failed++;
    }
  }
  return summary;
}
