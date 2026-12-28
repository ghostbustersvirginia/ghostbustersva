/**
 * Attendance marking (PRD 024, R7, R8), shared by the browser and the server.
 * The rules here are pure: db/attendance.ts reads the rows they work on.
 */

/** Marks are for events that started in the last 90 days (R7.3). */
export const ATTENDANCE_DAYS = 90;
/** Days of a multi-day event start within 6 days of each other (PRD 017). */
export const DAY_GROUP_DAYS = 6;
export const REMOVE_REASON_MAX = 300;

const DAY = 86_400_000;

export const ATTENDANCE_PATH = "/members/attendance";

/** The upload page in attendance mode (R7.4). */
export const attendanceUploadUrl = (eventId: string) =>
  `/members/photos?${new URLSearchParams({ event: eventId, attendance: "1" })}`;

/** What the rules need from a member_rsvps row. */
export interface AttendanceRsvp {
  eventId: string;
  status: "yes" | "maybe" | "no" | "none" | "removed";
  eventTitle: string;
  eventStart: Date;
  dayGroupTitle: string | null;
  cancelled: boolean;
}

/** What the rules need from an active mark. */
export interface ActiveMark {
  eventId: string;
  attendanceKey: string;
}

export type IneligibleReason = "no_rsvp" | "not_started" | "too_old" | "cancelled" | "marked";

export const INELIGIBLE_MESSAGES: Record<IneligibleReason, string> = {
  no_rsvp: "You can mark attendance only for events you RSVP'd Yes or Maybe to.",
  not_started: "You can mark attendance once the event starts.",
  too_old: `You can mark attendance only for events in the last ${ATTENDANCE_DAYS} days.`,
  cancelled: "This event was cancelled.",
  marked: "You've already marked your attendance at this event.",
};

/**
 * The member's other days of the same multi-day event (R7.2): rows with the same
 * day-group title starting within 6 days. A single event is its own group.
 */
function dayGroup(row: AttendanceRsvp, rows: AttendanceRsvp[]): AttendanceRsvp[] {
  if (!row.dayGroupTitle) return [row];
  return rows.filter(
    (r) =>
      !r.cancelled &&
      r.dayGroupTitle === row.dayGroupTitle &&
      Math.abs(r.eventStart.getTime() - row.eventStart.getTime()) <= DAY_GROUP_DAYS * DAY,
  );
}

/** R7.2: the event ID, or for a multi-day event the ID of the member's first day. */
export function attendanceKey(row: AttendanceRsvp, rows: AttendanceRsvp[]): string {
  const group = dayGroup(row, rows);
  const first = group.reduce((a, b) => (b.eventStart < a.eventStart ? b : a), group[0] ?? row);
  return first.eventId;
}

export type AttendanceCheck =
  | { ok: true; key: string; rsvpStatus: "yes" | "maybe"; row: AttendanceRsvp }
  | { ok: false; reason: IneligibleReason };

/**
 * Whether the member can mark `eventId` now (R7.3): RSVP'd Yes or Maybe, not
 * cancelled, started in the last 90 days, and no active mark on any day of it.
 * `rows` are the member's RSVPs around then; `marks` their active marks.
 */
export function checkAttendance(
  eventId: string,
  rows: AttendanceRsvp[],
  marks: ActiveMark[],
  now = Date.now(),
): AttendanceCheck {
  const row = rows.find((r) => r.eventId === eventId);
  if (!row || (row.status !== "yes" && row.status !== "maybe")) {
    return { ok: false, reason: "no_rsvp" };
  }
  if (row.cancelled) return { ok: false, reason: "cancelled" };
  const start = row.eventStart.getTime();
  if (start > now) return { ok: false, reason: "not_started" };
  if (start < now - ATTENDANCE_DAYS * DAY) return { ok: false, reason: "too_old" };
  const key = attendanceKey(row, rows);
  const groupIds = new Set(dayGroup(row, rows).map((r) => r.eventId));
  if (marks.some((m) => m.attendanceKey === key || groupIds.has(m.eventId))) {
    return { ok: false, reason: "marked" };
  }
  return { ok: true, key, rsvpStatus: row.status, row };
}

/** An event the member can mark, for the profile's list (R7.4). */
export interface AttendableEvent {
  /** The day to upload for: the latest started day of a multi-day event. */
  eventId: string;
  title: string;
  start: string;
  rsvpStatus: "yes" | "maybe";
}

/** R7.4: every event the member can mark, one per multi-day event, newest first. */
export function attendableEvents(
  rows: AttendanceRsvp[],
  marks: ActiveMark[],
  now = Date.now(),
): AttendableEvent[] {
  const byKey = new Map<string, AttendanceRsvp & { rsvpStatus: "yes" | "maybe" }>();
  for (const row of rows) {
    const check = checkAttendance(row.eventId, rows, marks, now);
    if (!check.ok) continue;
    const current = byKey.get(check.key);
    if (!current || row.eventStart > current.eventStart) {
      byKey.set(check.key, { ...row, rsvpStatus: check.rsvpStatus });
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.eventStart.getTime() - a.eventStart.getTime())
    .map((r) => ({
      eventId: r.eventId,
      title: r.eventTitle,
      start: r.eventStart.toISOString(),
      rsvpStatus: r.rsvpStatus,
    }));
}

/** GET /api/attendance/mine. */
export interface MyAttendanceResponse {
  ok: true;
  /** Active marks (R7.8). */
  attended: number;
  eligible: AttendableEvent[];
  /** With `?event=`: whether that event can be marked now. */
  event?: { eligible: true } | { eligible: false; reason: IneligibleReason };
}

/** One row of the officers' review list (R8.1). */
export interface AttendanceMark {
  id: number;
  memberEmail: string;
  memberName: string;
  slug: string | null;
  eventId: string;
  eventTitle: string;
  eventStart: string | null;
  markedAt: string;
  /** The RSVP when the mark was made. */
  rsvpStatus: "yes" | "maybe";
  /** The RSVP now, or null when the record has none. */
  currentStatus: AttendanceRsvp["status"] | null;
  /** R8.2: the RSVP is now No or removed, or the event was cancelled. */
  flagged: boolean;
  cancelled: boolean;
  photos: { fileName: string; productUrl: string }[];
  removedAt: string | null;
  removedBy: string | null;
  removedReason: string | null;
}

export interface AttendanceReviewResponse {
  ok: true;
  marks: AttendanceMark[];
}

/** DELETE /api/attendance/review: removes a mark (R8.3). */
export interface RemoveMarkRequest {
  id: number;
  reason?: string;
}

export const RSVP_STATUS_LABELS: Record<AttendanceRsvp["status"], string> = {
  yes: "Yes",
  maybe: "Maybe",
  no: "No",
  none: "No answer",
  removed: "Removed",
};

/** Whether the mark needs a second look (R8.2). */
export const markFlagged = (current: AttendanceRsvp["status"] | null, cancelled: boolean) =>
  cancelled || current === null || current === "no" || current === "removed" || current === "none";
