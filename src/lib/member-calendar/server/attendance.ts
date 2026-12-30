/**
 * Attendance for the routes (PRD 024, R7, R8): reads a member's RSVP record
 * and marks, and turns the review list into CSV.
 */
import { activeMarks, attendanceRsvps } from "../../db/attendance";
import type { Db } from "../../db/client";
import {
  attendableEvents,
  checkAttendance,
  RSVP_STATUS_LABELS,
  type AttendanceMark,
} from "../attendance";
import { csvCell } from "./logic";

/** The member's rows and marks, then the rules (R7.3). */
export async function memberAttendance(db: Db, email: string, now = Date.now()) {
  const [rows, marks] = await Promise.all([
    attendanceRsvps(db, email, now),
    activeMarks(db, email),
  ]);
  return {
    eligible: attendableEvents(rows, marks, now),
    check: (eventId: string) => checkAttendance(eventId, rows, marks, now),
  };
}

export const ATTENDANCE_CSV_COLUMNS = [
  "Marked",
  "Member",
  "Email",
  "Event",
  "Event start",
  "RSVP when marked",
  "RSVP now",
  "Flagged",
  "Photos",
  "Removed",
  "Removed by",
  "Reason",
];

const eastern = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const when = (iso: string | null) => (iso ? eastern.format(new Date(iso)).replace(",", "") : "");

/** The review list as CSV (R8.4), in the list's order. */
export function attendanceToCsv(marks: AttendanceMark[]): string {
  const rows = [ATTENDANCE_CSV_COLUMNS.join(",")];
  for (const m of marks) {
    rows.push(
      [
        csvCell(when(m.markedAt)),
        csvCell(m.memberName),
        csvCell(m.memberEmail),
        csvCell(m.eventTitle),
        csvCell(when(m.eventStart)),
        csvCell(RSVP_STATUS_LABELS[m.rsvpStatus]),
        csvCell(m.currentStatus ? RSVP_STATUS_LABELS[m.currentStatus] : "none recorded"),
        csvCell(m.flagged ? "yes" : ""),
        csvCell(m.photos.map((p) => p.productUrl).join(" ")),
        csvCell(when(m.removedAt)),
        csvCell(m.removedBy),
        csvCell(m.removedReason),
      ].join(","),
    );
  }
  return `${rows.join("\r\n")}\r\n`;
}
