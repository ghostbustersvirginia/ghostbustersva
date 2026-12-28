/**
 * Keeps the RSVP record (PRD 024, R6) in step with the site's RSVPs and with
 * what the sync sees in Google Calendar. Every call is best effort: a failure
 * is logged and never fails the RSVP or the sync (R6.4).
 */
import { getDb, warnDb } from "../../db/client";
import {
  markRsvpEventsCancelled,
  recordedEventIds,
  refreshRsvpEvents,
  upsertMemberRsvps,
  type RsvpEventFacts,
  type RsvpRecordStatus,
} from "../../db/member-rsvps";
import { parseEventTitle } from "../chapters";
import { clubMidnight } from "../profile";
import { dayGroupTitle } from "./day-groups";
import { getCalendarEvent, type GoogleEvent } from "./google-api";
import { REMOVED, type SnapshotStatus } from "./records";

/** The database, or null when it's not configured or can't be reached (R6.4). */
function database() {
  try {
    return getDb();
  } catch (error) {
    warnDb("rsvp record", error);
    return null;
  }
}

const STATUS: Record<SnapshotStatus, RsvpRecordStatus> = {
  accepted: "yes",
  tentative: "maybe",
  declined: "no",
  needsAction: "none",
  [REMOVED]: "removed",
};

export const recordStatus = (status: SnapshotStatus): RsvpRecordStatus => STATUS[status] ?? "none";

/** A Google start or end as an instant: midnight Eastern for an all-day date. */
function instant(value: { date?: string; dateTime?: string } | undefined): Date | null {
  if (value?.dateTime) return new Date(value.dateTime);
  if (value?.date) return new Date(clubMidnight(value.date));
  return null;
}

/** The facts the record keeps about an event, or null if it has no start. */
export function rsvpEventFacts(event: GoogleEvent): RsvpEventFacts | null {
  const start = instant(event.start);
  if (!start || Number.isNaN(start.getTime())) return null;
  const end = instant(event.end) ?? start;
  return {
    eventId: event.id,
    title: parseEventTitle(event.summary).title || "Event",
    start,
    end: Number.isNaN(end.getTime()) ? start : end,
    dayGroupTitle: dayGroupTitle(event),
  };
}

export interface RsvpChange {
  event: GoogleEvent;
  email: string;
  status: SnapshotStatus;
}

/** Records RSVPs made on the site or seen by the sync (R6.2). */
export async function recordRsvps(changes: RsvpChange[], source: "site" | "google") {
  const db = database();
  if (!db || changes.length === 0) return;
  try {
    const records = changes.flatMap(({ event, email, status }) => {
      const facts = rsvpEventFacts(event);
      return facts ? [{ event: facts, email, status: recordStatus(status), source }] : [];
    });
    await upsertMemberRsvps(db, records);
  } catch (error) {
    warnDb(`recordRsvps (${source})`, error);
  }
}

/** Updates titles and times of the events a sync pass saw (R6.3). Database only. */
export async function refreshSeenEvents(seen: GoogleEvent[]): Promise<void> {
  const db = database();
  if (!db) return;
  try {
    await refreshRsvpEvents(
      db,
      seen.flatMap((e) => rsvpEventFacts(e) ?? []),
    );
  } catch (error) {
    warnDb("refreshSeenEvents", error);
  }
}

/** How many vanished events a sync pass looks up one by one. */
const MISSING_LOOKUPS = 25;

/**
 * After a sync pass over [from, to), outside its lock (R6.3): looks up
 * recorded events in that window the pass didn't see. Those were cancelled or
 * deleted (marked cancelled), or moved out of the window (times updated).
 */
export async function checkVanishedEvents(
  calendarId: string,
  seenIds: Set<string>,
  from: Date,
  to: Date,
): Promise<void> {
  const db = database();
  if (!db) return;
  try {
    const missing = (await recordedEventIds(db, from, to)).filter((id) => !seenIds.has(id));
    const cancelled: string[] = [];
    const moved: RsvpEventFacts[] = [];
    for (const id of missing.slice(0, MISSING_LOOKUPS)) {
      const event = await getCalendarEvent(calendarId, id, { includeCancelled: true });
      const fact = event && event.status !== "cancelled" ? rsvpEventFacts(event) : null;
      if (fact) moved.push(fact);
      else cancelled.push(id);
    }
    await markRsvpEventsCancelled(db, cancelled);
    await refreshRsvpEvents(db, moved);
  } catch (error) {
    warnDb("checkVanishedEvents", error);
  }
}
