/**
 * Puts a member's new effective name on their upcoming RSVPs (PRD 024, R4.5).
 *
 * Google ignores a changed displayName on an attendee already on the event, by
 * PATCH or PUT (phase 0, probe 2). So each event takes two writes, both with
 * sendUpdates=none: the attendee list without the member, then with the
 * member's own attendee object back, renamed. The probe showed that sends no
 * email and leaves the event on the member's calendar with their answer.
 *
 * Both writes happen under the RSVP sync lock, so the sync never sees the
 * member missing and never records the gap as an RSVP change.
 *
 * When the member can't be put back, the attendee entry is recorded and the
 * daily cron puts them back (rename-repair.ts).
 */
import { SYNC_FUTURE_DAYS } from "./discord-watch";
import { memberEnv } from "./env";
import {
  getCalendarEvent,
  GoogleApiError,
  listCalendarEvents,
  patchEventAttendees,
  type GoogleAttendee,
  type GoogleEvent,
} from "./google-api";
import { normalizeEmail } from "./logic";
import { recordRenameRepair } from "./rename-repair";
import { withSyncLock } from "./store";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Attempts at putting the member back (R4.5): the first, then 3 retries. */
const READD_ATTEMPTS = 4;

export interface RenameOutcome {
  /** Events the member was renamed on. */
  renamed: string[];
  /** Events the member was left off: recorded for the daily cron to put back. */
  removed: string[];
  /** Events that couldn't be renamed, with the member still on them. */
  failed: string[];
}

const findAttendee = (event: GoogleEvent, email: string) =>
  (event.attendees ?? []).find((a) => normalizeEmail(a.email) === email);

/** Whether `event` has the member as an attendee under another name. */
export function needsRename(event: GoogleEvent, email: string, name: string): boolean {
  const attendee = findAttendee(event, normalizeEmail(email));
  return attendee !== undefined && (attendee.displayName ?? "") !== name;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type One = "renamed" | "unchanged" | "removed" | "failed";

/** Renames the member on one event; the caller holds the sync lock. */
async function renameOne(
  calendarId: string,
  eventId: string,
  email: string,
  name: string,
): Promise<One> {
  const current = await getCalendarEvent(calendarId, eventId);
  if (!current?.etag) return "failed";
  const attendee = findAttendee(current, email);
  if (!attendee || (attendee.displayName ?? "") === name) return "unchanged";

  // Everything about the member is kept but the name: answer, comment, guests.
  const renamed: GoogleAttendee = { ...attendee, displayName: name };
  const without = (current.attendees ?? []).filter((a) => normalizeEmail(a.email) !== email);

  let event: GoogleEvent;
  try {
    event = await patchEventAttendees(calendarId, eventId, current.etag, without, "none");
  } catch (error) {
    // Nothing changed yet: the member is still on the event.
    console.error(`[profile] rename: removing ${email} from ${eventId} failed:`, error);
    return "failed";
  }

  for (let attempt = 1; attempt <= READD_ATTEMPTS; attempt++) {
    try {
      const rest = (event.attendees ?? []).filter((a) => normalizeEmail(a.email) !== email);
      await patchEventAttendees(calendarId, eventId, event.etag ?? "", [...rest, renamed], "none");
      return "renamed";
    } catch (error) {
      if (attempt === READD_ATTEMPTS) {
        const recorded = await recordRenameRepair({
          email,
          eventId,
          attendee: renamed,
          lastError: error instanceof Error ? error.message : String(error),
        });
        console.error(
          `[profile] rename: ${email} was removed from ${eventId} and couldn't be put back. ` +
            (recorded
              ? "The daily cron will add them back."
              : `Add them back with status ${attendee.responseStatus ?? "needsAction"}.`),
          error,
        );
        return "removed";
      }
      // An ETag conflict means someone else wrote: work from their version.
      if (error instanceof GoogleApiError && error.status === 412) {
        const fresh = await getCalendarEvent(calendarId, eventId).catch(() => null);
        if (fresh) event = fresh;
      }
      await sleep(250 * attempt);
    }
  }
  return "removed";
}

/**
 * Renames the member on every upcoming event they're on (R4.5): from now to
 * the end of the sync window. Past events keep the old name. Events are done
 * one at a time, each under its own hold of the sync lock, so RSVPs and the
 * sync can run in between.
 */
export async function renameOnUpcomingEvents(
  memberEmail: string,
  name: string,
  now = Date.now(),
): Promise<RenameOutcome> {
  const outcome: RenameOutcome = { renamed: [], removed: [], failed: [] };
  const email = normalizeEmail(memberEmail);
  if (!name.trim()) return outcome;

  const calendarId = memberEnv.calendarId();
  const events = await listCalendarEvents(
    calendarId,
    new Date(now).toISOString(),
    new Date(now + SYNC_FUTURE_DAYS * DAY_MS).toISOString(),
  );
  for (const event of events.filter((e) => needsRename(e, email, name))) {
    let result: One;
    try {
      result = await withSyncLock(() => renameOne(calendarId, event.id, email, name));
    } catch (error) {
      console.error(`[profile] rename on ${event.id} failed:`, error);
      result = "failed";
    }
    if (result === "renamed") outcome.renamed.push(event.id);
    else if (result === "removed") outcome.removed.push(event.id);
    else if (result === "failed") outcome.failed.push(event.id);
  }
  if (outcome.renamed.length || outcome.removed.length || outcome.failed.length) {
    console.log(
      `[profile] renamed ${email} on ${outcome.renamed.length} events` +
        (outcome.failed.length ? `, ${outcome.failed.length} failed` : "") +
        (outcome.removed.length ? `, ${outcome.removed.length} LEFT OFF` : ""),
    );
  }
  return outcome;
}
