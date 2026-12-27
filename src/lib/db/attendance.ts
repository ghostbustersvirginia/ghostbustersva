/**
 * Attendance marks in Neon (PRD 024, R7, R8). These take a database and throw;
 * the routes decide what a failure means. The mark itself is written with its
 * photo upload, in logs.ts (R7.6).
 */
import { and, asc, count, desc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import {
  ATTENDANCE_DAYS,
  DAY_GROUP_DAYS,
  markFlagged,
  type ActiveMark,
  type AttendanceMark,
  type AttendanceRsvp,
} from "../member-calendar/attendance";
import type { Db } from "./client";
import { normEmail } from "./discord-links";
import {
  eventAttendance,
  memberProfiles,
  memberRsvps,
  photoUploadItems,
  photoUploads,
} from "./schema";

const DAY = 86_400_000;

/**
 * The member's RSVPs that could matter now: events in the last 90 days, with
 * a day-group's worth either side for multi-day events (R7.2).
 */
export async function attendanceRsvps(
  db: Db,
  email: string,
  now = Date.now(),
): Promise<AttendanceRsvp[]> {
  const rows = await db
    .select({
      eventId: memberRsvps.eventId,
      status: memberRsvps.status,
      eventTitle: memberRsvps.eventTitle,
      eventStart: memberRsvps.eventStart,
      dayGroupTitle: memberRsvps.dayGroupTitle,
      cancelled: memberRsvps.cancelled,
    })
    .from(memberRsvps)
    .where(
      and(
        eq(memberRsvps.memberEmail, normEmail(email)),
        gte(memberRsvps.eventStart, new Date(now - (ATTENDANCE_DAYS + DAY_GROUP_DAYS) * DAY)),
        lte(memberRsvps.eventStart, new Date(now + DAY_GROUP_DAYS * DAY)),
      ),
    );
  return rows as AttendanceRsvp[];
}

/** The member's marks that haven't been removed. */
export async function activeMarks(db: Db, email: string): Promise<ActiveMark[]> {
  return db
    .select({ eventId: eventAttendance.eventId, attendanceKey: eventAttendance.attendanceKey })
    .from(eventAttendance)
    .where(
      and(eq(eventAttendance.memberEmail, normEmail(email)), isNull(eventAttendance.removedAt)),
    );
}

/** Events attended (R7.8): marks that haven't been removed. */
export async function attendedCount(db: Db, email: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(eventAttendance)
    .where(
      and(eq(eventAttendance.memberEmail, normEmail(email)), isNull(eventAttendance.removedAt)),
    );
  return Number(row?.n ?? 0);
}

/**
 * The officers' review list (R8.1): marks made in the last 90 days, newest
 * first, removed ones included, with the event, the member's RSVP now, and
 * the photos of the upload that made the mark.
 */
export async function reviewMarks(db: Db, now = Date.now()): Promise<AttendanceMark[]> {
  const rows = await db
    .select({
      mark: eventAttendance,
      eventTitle: memberRsvps.eventTitle,
      eventStart: memberRsvps.eventStart,
      currentStatus: memberRsvps.status,
      cancelled: memberRsvps.cancelled,
      displayName: memberProfiles.displayName,
      googleName: memberProfiles.googleName,
      slug: memberProfiles.slug,
      uploadName: photoUploads.memberName,
    })
    .from(eventAttendance)
    .leftJoin(
      memberRsvps,
      and(
        eq(memberRsvps.eventId, eventAttendance.eventId),
        eq(memberRsvps.memberEmail, eventAttendance.memberEmail),
      ),
    )
    .leftJoin(memberProfiles, eq(memberProfiles.memberEmail, eventAttendance.memberEmail))
    .leftJoin(photoUploads, eq(photoUploads.id, eventAttendance.uploadId))
    .where(gte(eventAttendance.markedAt, new Date(now - ATTENDANCE_DAYS * DAY)))
    .orderBy(desc(eventAttendance.markedAt), desc(eventAttendance.id));

  const uploadIds = [...new Set(rows.map((r) => r.mark.uploadId).filter((id) => id !== null))];
  const items =
    uploadIds.length === 0
      ? []
      : await db
          .select({
            uploadId: photoUploadItems.uploadId,
            fileName: photoUploadItems.fileName,
            productUrl: photoUploadItems.productUrl,
          })
          .from(photoUploadItems)
          .where(inArray(photoUploadItems.uploadId, uploadIds))
          .orderBy(asc(photoUploadItems.uploadId), asc(photoUploadItems.position));

  return rows.map(({ mark, ...r }) => {
    const currentStatus = (r.currentStatus ?? null) as AttendanceMark["currentStatus"];
    const cancelled = r.cancelled ?? false;
    return {
      id: mark.id,
      memberEmail: mark.memberEmail,
      memberName:
        r.displayName?.trim() || r.googleName?.trim() || r.uploadName?.trim() || mark.memberEmail,
      slug: r.slug ?? null,
      eventId: mark.eventId,
      eventTitle: r.eventTitle ?? "(event not found)",
      eventStart: r.eventStart?.toISOString() ?? null,
      markedAt: mark.markedAt.toISOString(),
      rsvpStatus: mark.rsvpStatus as AttendanceMark["rsvpStatus"],
      currentStatus,
      flagged: markFlagged(currentStatus, cancelled),
      cancelled,
      photos: items
        .filter((i) => i.uploadId === mark.uploadId)
        .map(({ fileName, productUrl }) => ({ fileName, productUrl })),
      removedAt: mark.removedAt?.toISOString() ?? null,
      removedBy: mark.removedBy,
      removedReason: mark.removedReason,
    };
  });
}

/**
 * Removes a mark (R8.3). The photos stay in the album. False when there's no
 * such mark, or it was already removed.
 */
export async function removeMark(
  db: Db,
  id: number,
  by: string,
  reason: string | null,
  now = new Date(),
): Promise<boolean> {
  const removed = await db
    .update(eventAttendance)
    .set({ removedAt: now, removedBy: normEmail(by), removedReason: reason })
    .where(and(eq(eventAttendance.id, id), isNull(eventAttendance.removedAt)))
    .returning({ id: eventAttendance.id });
  return removed.length > 0;
}
