/**
 * The officers' attendance review as CSV (PRD 024, R8.4). Organizers only.
 */
import type { APIRoute } from "astro";
import { reviewMarks } from "../../../lib/db/attendance";
import { getDb } from "../../../lib/db/client";
import { clubDate } from "../../../lib/member-calendar/profile";
import { attendanceToCsv } from "../../../lib/member-calendar/server/attendance";
import { apiError, requireMember, serverError } from "../../../lib/member-calendar/server/http";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  try {
    const check = await requireMember(request, { organizer: true });
    if (!check.ok) return check.response;
    const db = getDb();
    if (!db) {
      return apiError("attendance_unavailable", 503, "Attendance isn't available right now.");
    }
    const headers = new Headers({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="gbva-attendance-${clubDate(Date.now())}.csv"`,
      "Cache-Control": "private, no-store",
    });
    if (check.setCookie) headers.append("Set-Cookie", check.setCookie);
    return new Response(attendanceToCsv(await reviewMarks(db)), { status: 200, headers });
  } catch (error) {
    return serverError("attendance csv", error);
  }
};
