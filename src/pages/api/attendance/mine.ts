/**
 * The signed-in member's attendance (PRD 024, R7.4, R7.8).
 *  GET [?event=<id>] → MyAttendanceResponse: the count, the events they can
 *  mark, and with `event`, whether that one can be marked now.
 */
import type { APIRoute } from "astro";
import { attendedCount } from "../../../lib/db/attendance";
import { getDb } from "../../../lib/db/client";
import type { MyAttendanceResponse } from "../../../lib/member-calendar/attendance";
import { memberAttendance } from "../../../lib/member-calendar/server/attendance";
import {
  apiError,
  json,
  requireMember,
  serverError,
  withCookie,
} from "../../../lib/member-calendar/server/http";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  try {
    const check = await requireMember(request);
    if (!check.ok) return check.response;
    const db = getDb();
    if (!db) {
      return apiError("attendance_unavailable", 503, "Attendance isn't available right now.");
    }
    const { email } = check.session;
    const eventId = new URL(request.url).searchParams.get("event")?.trim();
    const [attendance, attended] = await Promise.all([
      memberAttendance(db, email),
      attendedCount(db, email),
    ]);
    const body: MyAttendanceResponse = { ok: true, attended, eligible: attendance.eligible };
    if (eventId) {
      const result = attendance.check(eventId);
      body.event = result.ok ? { eligible: true } : { eligible: false, reason: result.reason };
    }
    return withCookie(json(body), check.setCookie);
  } catch (error) {
    return serverError("attendance mine", error);
  }
};
