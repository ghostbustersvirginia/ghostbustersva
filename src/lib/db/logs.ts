/**
 * Logs kept in Neon, never trimmed or expired (PRD 022, R3): event edits, late
 * RSVP changes, photo uploads, and public calendar writes (PRD 023, R8).
 *
 * The append/read functions keep the names and failure behaviour of the Redis
 * versions they replace: without a database, or when a query fails, they log
 * and return an empty result, never throw. The insert* functions take a
 * database, report how many rows were new, and do throw; the backfill uses them.
 */
import { and, asc, count, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { PhotoUploadLogEntry } from "../member-calendar/photos";
import type { EventEditAuditEntry } from "../member-calendar/server/event-edit";
import type { LateChangeRecord, SnapshotStatus } from "../member-calendar/server/records";
import { getDb, warnDb, type Db } from "./client";
import {
  eventEdits,
  lateRsvpChanges,
  photoUploadItems,
  photoUploads,
  publicEventChanges,
} from "./schema";

const norm = (email: string) => email.trim().toLowerCase();

/** Rows from a raw query: each driver wraps them differently, but both have `rows`. */
function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] }).rows ?? [];
}

/* --- Event edits (PRD 018, R4.12) ----------------------------------------- */

export async function insertEventEdits(db: Db, entries: EventEditAuditEntry[]): Promise<number> {
  if (entries.length === 0) return 0;
  const added = await db
    .insert(eventEdits)
    .values(
      entries.map((entry) => ({
        at: new Date(entry.at),
        action: entry.action ?? "edit",
        editorEmail: norm(entry.editor),
        eventId: entry.eventId,
        scope: entry.scope,
        fields: entry.fields,
        notified: entry.notified,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: eventEdits.id });
  return added.length;
}

/** Records one entry: field names, never values. */
export async function appendEventEdit(entry: EventEditAuditEntry): Promise<void> {
  const db = getDb();
  if (!db) {
    console.error("[member-calendar] Event edit not audited: the database is not configured");
    return;
  }
  try {
    await insertEventEdits(db, [entry]);
  } catch (error) {
    warnDb("appendEventEdit", error);
  }
}

/* --- Late RSVP changes (PRD 008, R7) -------------------------------------- */

export async function insertLateChanges(db: Db, records: LateChangeRecord[]): Promise<number> {
  if (records.length === 0) return 0;
  const added = await db
    .insert(lateRsvpChanges)
    .values(
      records.map((record) => ({
        eventId: record.eventId,
        eventTitle: record.eventTitle,
        rawTitle: record.rawTitle,
        chapter: record.chapter,
        eventStart: record.eventStart,
        memberEmail: norm(record.memberEmail),
        memberName: record.memberName,
        previousStatus: record.previousStatus,
        newStatus: record.newStatus,
        changedAt: new Date(record.changedAt),
        minutesBeforeStart: record.minutesBeforeStart,
        source: record.source,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: lateRsvpChanges.id });
  return added.length;
}

export async function appendLateChanges(records: LateChangeRecord[]): Promise<void> {
  if (records.length === 0) return;
  const db = getDb();
  if (!db) {
    console.error(
      "[member-calendar] Late RSVP change not recorded: the database is not configured",
    );
    return;
  }
  try {
    await insertLateChanges(db, records);
  } catch (error) {
    warnDb("appendLateChanges", error);
  }
}

/** Changes made between `from` and `to` (inclusive), oldest first; empty without a database. */
export async function readLateChanges(from: Date, to: Date): Promise<LateChangeRecord[]> {
  const db = getDb();
  if (!db) return [];
  const rows = await db
    .select()
    .from(lateRsvpChanges)
    .where(and(gte(lateRsvpChanges.changedAt, from), lte(lateRsvpChanges.changedAt, to)))
    .orderBy(asc(lateRsvpChanges.changedAt), asc(lateRsvpChanges.id));
  return rows.map((row) => ({
    eventId: row.eventId,
    eventTitle: row.eventTitle,
    rawTitle: row.rawTitle,
    chapter: row.chapter,
    eventStart: row.eventStart,
    memberEmail: row.memberEmail,
    memberName: row.memberName,
    previousStatus: row.previousStatus as SnapshotStatus,
    newStatus: row.newStatus as SnapshotStatus,
    changedAt: row.changedAt.toISOString(),
    minutesBeforeStart: row.minutesBeforeStart,
    source: row.source as LateChangeRecord["source"],
  }));
}

/* --- Photo uploads (PRD 021, R6) ------------------------------------------ */

/** Organizers' log, a page at a time (R3.3). */
export const PHOTO_UPLOADS_PAGE = 100;

/** The attendance mark a photo upload makes (PRD 024, R7.6). */
export interface UploadAttendance {
  key: string;
  rsvpStatus: "yes" | "maybe";
}

/**
 * Inserts one batch and its photos in a single statement, so they land together
 * on both Neon's HTTP driver and PGlite. Returns false when the batch was
 * already there (same event, member and time).
 */
export async function insertPhotoUpload(
  db: Db,
  eventId: string,
  entry: PhotoUploadLogEntry,
): Promise<boolean> {
  return (await recordPhotoUpload(db, eventId, entry)).uploaded;
}

/**
 * insertPhotoUpload, plus the attendance mark when one is given, in the same
 * statement (PRD 024, R7.6). `marked` is false when the member already had an
 * active mark for the event, or the batch was already there.
 */
export async function recordPhotoUpload(
  db: Db,
  eventId: string,
  entry: PhotoUploadLogEntry,
  attendance?: UploadAttendance,
): Promise<{ uploaded: boolean; marked: boolean }> {
  const items = entry.photos.map((photo, position) => ({
    position,
    file_name: photo.fileName,
    media_item_id: photo.mediaItemId,
    product_url: photo.productUrl,
    caption: photo.caption ?? null,
  }));
  // Postgres runs every data-modifying CTE to completion, read or not.
  const result = await db.execute(sql`
    with upload as (
      insert into photo_uploads (event_id, at, member_email, member_name, note, failed)
      values (${eventId}, ${entry.at}::timestamptz, ${norm(entry.email)}, ${entry.name},
              ${entry.note}, ${entry.failed})
      on conflict on constraint photo_uploads_entry_key do nothing
      returning id
    ), added as (
      insert into photo_upload_items
        (upload_id, position, file_name, media_item_id, product_url, caption)
      select upload.id, item.position, item.file_name, item.media_item_id, item.product_url,
             item.caption
      from upload
      cross join jsonb_to_recordset(${JSON.stringify(items)}::jsonb)
        as item(position int, file_name text, media_item_id text, product_url text, caption text)
      on conflict on constraint photo_upload_items_media_item_key do nothing
      returning 1
    ), marked as (
      insert into event_attendance
        (member_email, attendance_key, event_id, upload_id, rsvp_status, marked_at)
      select ${norm(entry.email)}, ${attendance?.key ?? ""}, ${eventId}, upload.id,
             ${attendance?.rsvpStatus ?? "yes"}, ${entry.at}::timestamptz
      from upload
      where ${attendance ? 1 : 0} = 1
      on conflict (member_email, attendance_key) where removed_at is null do nothing
      returning 1
    )
    select (select count(*) from upload)::int as uploads,
           (select count(*) from marked)::int as marked
  `);
  const row = rowsOf<{ uploads: number; marked: number }>(result)[0];
  return { uploaded: (row?.uploads ?? 0) > 0, marked: (row?.marked ?? 0) > 0 };
}

async function photoTotal(db: Db, eventId: string): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(photoUploadItems)
    .innerJoin(photoUploads, eq(photoUploads.id, photoUploadItems.uploadId))
    .where(eq(photoUploads.eventId, eventId));
  return Number(row?.total ?? 0);
}

/**
 * Records one batch and returns the event's new photo total, or null if it
 * couldn't be recorded. Never throws: the photos are already in the album.
 */
export async function appendPhotoUpload(
  eventId: string,
  entry: PhotoUploadLogEntry,
): Promise<number | null> {
  const db = getDb();
  if (!db) {
    console.error("[member-calendar] Photo upload not logged: the database is not configured");
    return null;
  }
  try {
    await insertPhotoUpload(db, eventId, entry);
    return await photoTotal(db, eventId);
  } catch (error) {
    warnDb("appendPhotoUpload", error);
    return null;
  }
}

/**
 * appendPhotoUpload with an attendance mark (PRD 024, R7.6). Never throws: the
 * photos are already in the album. `marked` is false when the mark couldn't be
 * written, including when the database is down.
 */
export async function appendAttendanceUpload(
  eventId: string,
  entry: PhotoUploadLogEntry,
  attendance: UploadAttendance,
): Promise<{ total: number | null; marked: boolean }> {
  const db = getDb();
  if (!db) {
    console.error("[member-calendar] Attendance not recorded: the database is not configured");
    return { total: null, marked: false };
  }
  try {
    const { marked } = await recordPhotoUpload(db, eventId, entry, attendance);
    return { total: await photoTotal(db, eventId), marked };
  } catch (error) {
    warnDb("appendAttendanceUpload", error);
    return { total: null, marked: false };
  }
}

/** The event's photo total; 0 without a database. */
export async function readPhotoUploadTotal(eventId: string): Promise<number> {
  const db = getDb();
  if (!db) return 0;
  try {
    return await photoTotal(db, eventId);
  } catch (error) {
    warnDb("readPhotoUploadTotal", error);
    return 0;
  }
}

export interface PhotoUploadPage {
  entries: PhotoUploadLogEntry[];
  /** Pass as `before` for the next, older page; null when there's no more. */
  nextBefore: number | null;
}

/**
 * The event's batches, newest first by upload time, a page at a time. Holds
 * emails: organizers only. Ordered by time, not id: backfilled batches get
 * newer ids than live ones written before the backfill ran.
 */
export async function readPhotoUploads(
  eventId: string,
  { before, limit = PHOTO_UPLOADS_PAGE }: { before?: number; limit?: number } = {},
): Promise<PhotoUploadPage> {
  const db = getDb();
  if (!db) return { entries: [], nextBefore: null };
  try {
    const uploads = await db
      .select()
      .from(photoUploads)
      .where(
        before === undefined
          ? eq(photoUploads.eventId, eventId)
          : and(
              eq(photoUploads.eventId, eventId),
              sql`(${photoUploads.at}, ${photoUploads.id}) <
                (select p.at, p.id from photo_uploads p where p.id = ${before})`,
            ),
      )
      .orderBy(desc(photoUploads.at), desc(photoUploads.id))
      .limit(limit + 1);
    const page = uploads.slice(0, limit);
    const items =
      page.length === 0
        ? []
        : await db
            .select()
            .from(photoUploadItems)
            .where(
              inArray(
                photoUploadItems.uploadId,
                page.map((upload) => upload.id),
              ),
            )
            .orderBy(asc(photoUploadItems.uploadId), asc(photoUploadItems.position));
    const entries = page.map((upload) => ({
      id: upload.id,
      at: upload.at.toISOString(),
      email: upload.memberEmail,
      name: upload.memberName,
      note: upload.note,
      failed: upload.failed,
      photos: items
        .filter((item) => item.uploadId === upload.id)
        .map((item) => ({
          fileName: item.fileName,
          mediaItemId: item.mediaItemId,
          productUrl: item.productUrl,
          ...(item.caption ? { caption: item.caption } : {}),
        })),
    }));
    const last = page.at(-1);
    return { entries, nextBefore: uploads.length > limit && last ? last.id : null };
  } catch (error) {
    warnDb("readPhotoUploads", error);
    return { entries: [], nextBefore: null };
  }
}

/* --- Public calendar writes (PRD 023, R8) -------------------------------- */

export type PublicChangeAction = "published" | "updated" | "cancelled" | "restored" | "unpublished";
export type PublicChangeSource = "site" | "sync" | "backfill";

export interface PublicChangeEntry {
  eventId: string;
  copyId: string;
  action: PublicChangeAction;
  source: PublicChangeSource;
  /** The signed-in editor, for `site` only. */
  editor?: string | null;
  title: string;
  fields?: string[];
}

export async function insertPublicChanges(db: Db, entries: PublicChangeEntry[]): Promise<number> {
  if (entries.length === 0) return 0;
  const added = await db
    .insert(publicEventChanges)
    .values(
      entries.map((entry) => ({
        eventId: entry.eventId,
        copyId: entry.copyId,
        action: entry.action,
        source: entry.source,
        editorEmail: entry.source === "site" && entry.editor ? norm(entry.editor) : null,
        title: entry.title,
        fields: entry.fields ?? [],
      })),
    )
    .returning({ id: publicEventChanges.id });
  return added.length;
}

/** Records public calendar writes after they succeed (R8.2). Never throws (R8.5). */
export async function appendPublicChanges(entries: PublicChangeEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const db = getDb();
  if (!db) {
    console.error(
      "[member-calendar] Public calendar writes not logged: the database is not configured",
    );
    return;
  }
  try {
    await insertPublicChanges(db, entries);
  } catch (error) {
    warnDb("appendPublicChanges", error);
  }
}
