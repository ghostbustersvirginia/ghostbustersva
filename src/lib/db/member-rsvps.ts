/**
 * The RSVP record in Neon (PRD 024, R6). These functions take a database and
 * throw; server/rsvp-record.ts wraps them so a failure never fails an RSVP or
 * the sync (R6.4).
 */
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "./client";
import { normEmail } from "./discord-links";
import { memberRsvps } from "./schema";

export type RsvpRecordStatus = "yes" | "maybe" | "no" | "none" | "removed";

/** What the record keeps about an event, kept current by the sync (R6.3). */
export interface RsvpEventFacts {
  eventId: string;
  title: string;
  start: Date;
  end: Date;
  dayGroupTitle: string | null;
}

export interface RsvpRecord {
  event: RsvpEventFacts;
  email: string;
  status: RsvpRecordStatus;
  source: "site" | "google";
}

/** Upserts one row per member per event (R6.2), in one statement. */
export async function upsertMemberRsvps(
  db: Db,
  records: RsvpRecord[],
  now = new Date(),
): Promise<void> {
  if (records.length === 0) return;
  // One row per key: Postgres refuses an upsert that touches a row twice.
  const rows = new Map<string, typeof memberRsvps.$inferInsert>();
  for (const r of records) {
    const memberEmail = normEmail(r.email);
    rows.set(`${r.event.eventId}\n${memberEmail}`, {
      eventId: r.event.eventId,
      memberEmail,
      status: r.status,
      eventTitle: r.event.title,
      eventStart: r.event.start,
      eventEnd: r.event.end,
      dayGroupTitle: r.event.dayGroupTitle,
      cancelled: false,
      source: r.source,
      updatedAt: now,
    });
  }
  await db
    .insert(memberRsvps)
    .values([...rows.values()])
    .onConflictDoUpdate({
      target: [memberRsvps.eventId, memberRsvps.memberEmail],
      set: {
        status: sql`excluded.status`,
        eventTitle: sql`excluded.event_title`,
        eventStart: sql`excluded.event_start`,
        eventEnd: sql`excluded.event_end`,
        dayGroupTitle: sql`excluded.day_group_title`,
        cancelled: false,
        source: sql`excluded.source`,
        updatedAt: sql`excluded.updated_at`,
      },
    });
}

/**
 * Adds rows for members with none yet for the event, leaving existing rows as
 * they are: for the backfill, whose answers may be older than what the site
 * has since recorded. Returns how many rows were added.
 */
export async function insertMemberRsvpsIfAbsent(
  db: Db,
  records: RsvpRecord[],
  now = new Date(),
): Promise<number> {
  if (records.length === 0) return 0;
  const rows = new Map<string, typeof memberRsvps.$inferInsert>();
  for (const r of records) {
    const memberEmail = normEmail(r.email);
    const key = `${r.event.eventId}\n${memberEmail}`;
    if (rows.has(key)) continue;
    rows.set(key, {
      eventId: r.event.eventId,
      memberEmail,
      status: r.status,
      eventTitle: r.event.title,
      eventStart: r.event.start,
      eventEnd: r.event.end,
      dayGroupTitle: r.event.dayGroupTitle,
      cancelled: false,
      source: r.source,
      updatedAt: now,
    });
  }
  let added = 0;
  const values = [...rows.values()];
  // A few hundred rows a statement keeps each well under Postgres' parameter limit.
  for (let i = 0; i < values.length; i += 500) {
    const inserted = await db
      .insert(memberRsvps)
      .values(values.slice(i, i + 500))
      .onConflictDoNothing({ target: [memberRsvps.eventId, memberRsvps.memberEmail] })
      .returning({ eventId: memberRsvps.eventId });
    added += inserted.length;
  }
  return added;
}

/**
 * Brings every row for these events up to date with them (R6.3): title, times
 * and day group, and un-cancels an event that's back. One statement; rows that
 * already match aren't touched. Returns how many rows changed.
 */
export async function refreshRsvpEvents(
  db: Db,
  events: RsvpEventFacts[],
  now = new Date(),
): Promise<number> {
  if (events.length === 0) return 0;
  const values = sql.join(
    events.map(
      (e) =>
        sql`(${e.eventId}, ${e.title}, ${e.start.toISOString()}::timestamptz, ${e.end.toISOString()}::timestamptz, ${e.dayGroupTitle}::text)`,
    ),
    sql`, `,
  );
  const changed = await db.execute(sql`
    update member_rsvps as m
    set event_title = v.title, event_start = v.event_start, event_end = v.event_end,
        day_group_title = v.day_group_title, cancelled = false, updated_at = ${now.toISOString()}::timestamptz
    from (values ${values}) as v(event_id, title, event_start, event_end, day_group_title)
    where m.event_id = v.event_id
      and (m.event_title is distinct from v.title
        or m.event_start is distinct from v.event_start
        or m.event_end is distinct from v.event_end
        or m.day_group_title is distinct from v.day_group_title
        or m.cancelled)
    returning m.event_id`);
  return rowCount(changed);
}

/** Neon returns `{ rows }`, PGlite `{ rows }` too; either way, count them. */
function rowCount(result: unknown): number {
  const rows = (result as { rows?: unknown[] } | unknown[] | null) ?? [];
  return Array.isArray(rows) ? rows.length : (rows.rows?.length ?? 0);
}

/** Recorded events starting in [from, to) that aren't cancelled: the sync's window. */
export async function recordedEventIds(db: Db, from: Date, to: Date): Promise<string[]> {
  const rows = await db
    .selectDistinct({ eventId: memberRsvps.eventId })
    .from(memberRsvps)
    .where(
      and(
        gte(memberRsvps.eventStart, from),
        lt(memberRsvps.eventStart, to),
        eq(memberRsvps.cancelled, false),
      ),
    );
  return rows.map((r) => r.eventId);
}

/** Marks events cancelled or deleted (R6.3); their rows stay. */
export async function markRsvpEventsCancelled(
  db: Db,
  eventIds: string[],
  now = new Date(),
): Promise<void> {
  if (eventIds.length === 0) return;
  await db
    .update(memberRsvps)
    .set({ cancelled: true, updatedAt: now })
    .where(inArray(memberRsvps.eventId, eventIds));
}
