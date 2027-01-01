/**
 * A one-time backfill of the RSVP record (PRD 024, R6) from Google Calendar's
 * guest lists. The record started empty when profiles shipped, and the sync
 * records only changes it sees, so answers given before then were missing:
 * members couldn't mark attendance for those events.
 *
 * It lists events from BACKFILL_PAST_DAYS ago to BACKFILL_FUTURE_DAYS ahead
 * and adds a row for each guest with none yet for the event. Existing rows
 * are left alone: they are newer than the guest list's history. The daily
 * calendar cron runs it; a Redis marker stops it after it has run once.
 */
import { getDb } from "../../db/client";
import { insertMemberRsvpsIfAbsent, type RsvpRecord } from "../../db/member-rsvps";
import { memberEnv } from "./env";
import { listCalendarEvents } from "./google-api";
import { personAttendees } from "./logic";
import type { SnapshotStatus } from "./records";
import { recordStatus, rsvpEventFacts } from "./rsvp-record";
import { getRedis } from "./store";

export const BACKFILL_PAST_DAYS = 365;
export const BACKFILL_FUTURE_DAYS = 180;
export const BACKFILL_MARKER = "member-rsvps-backfill";
const LOCK_KEY = "member-rsvps-backfill-lock";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Google lists at most this span per request here, to keep each page small. */
const CHUNK_DAYS = 60;

export type BackfillResult =
  { skipped: "disabled" | "done" | "busy" } | { events: number; guests: number; added: number };

export async function backfillMemberRsvps(nowMs = Date.now()): Promise<BackfillResult> {
  const redis = getRedis();
  const db = getDb();
  if (!redis || !db) return { skipped: "disabled" };
  if (await redis.get(BACKFILL_MARKER)) return { skipped: "done" };
  if ((await redis.set(LOCK_KEY, "1", { nx: true, ex: 900 })) !== "OK") return { skipped: "busy" };

  try {
    const calendarId = memberEnv.calendarId();
    const excluded = memberEnv.groupAddresses();
    const end = nowMs + BACKFILL_FUTURE_DAYS * DAY_MS;
    let events = 0;
    let guests = 0;
    let added = 0;
    for (let from = nowMs - BACKFILL_PAST_DAYS * DAY_MS; from < end; from += CHUNK_DAYS * DAY_MS) {
      const to = Math.min(from + CHUNK_DAYS * DAY_MS, end);
      const listed = await listCalendarEvents(
        calendarId,
        new Date(from).toISOString(),
        new Date(to).toISOString(),
      );
      const records: RsvpRecord[] = [];
      for (const event of listed) {
        // An event spanning a chunk boundary is listed twice: count it in the chunk it starts in.
        const facts = rsvpEventFacts(event);
        if (!facts || facts.start.getTime() < from) continue;
        events++;
        for (const guest of personAttendees(event, calendarId, excluded)) {
          if (!guest.email) continue;
          const status = (guest.responseStatus ?? "needsAction") as SnapshotStatus;
          records.push({
            event: facts,
            email: guest.email,
            status: recordStatus(status),
            source: "google",
          });
        }
      }
      guests += records.length;
      added += await insertMemberRsvpsIfAbsent(db, records);
    }
    const result = { events, guests, added };
    await redis.set(BACKFILL_MARKER, { ...result, at: new Date(nowMs).toISOString() });
    console.log("[profile] member RSVPs backfilled:", result);
    return result;
  } finally {
    await redis.del(LOCK_KEY);
  }
}
