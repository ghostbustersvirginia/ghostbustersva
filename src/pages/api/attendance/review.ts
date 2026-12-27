/**
 * The officers' attendance review (PRD 024, R8). Organizers only.
 *  GET                      → AttendanceReviewResponse: the last 90 days' marks
 *  DELETE { id, reason? }   → { ok }: removes a mark; its photos stay in the album
 */
import type { APIRoute } from "astro";
import { removeMark, reviewMarks } from "../../../lib/db/attendance";
import { getDb } from "../../../lib/db/client";
import {
  REMOVE_REASON_MAX,
  type AttendanceReviewResponse,
} from "../../../lib/member-calendar/attendance";
import {
  apiError,
  isAllowedOrigin,
  json,
  requireMember,
  serverError,
  withCookie,
} from "../../../lib/member-calendar/server/http";

export const prerender = false;

const unavailable = () =>
  apiError("attendance_unavailable", 503, "Attendance isn't available right now.");

export const GET: APIRoute = async ({ request }) => {
  try {
    const check = await requireMember(request, { organizer: true });
    if (!check.ok) return check.response;
    const db = getDb();
    if (!db) return unavailable();
    const body: AttendanceReviewResponse = { ok: true, marks: await reviewMarks(db) };
    return withCookie(json(body), check.setCookie);
  } catch (error) {
    return serverError("attendance review", error);
  }
};

export const DELETE: APIRoute = async ({ request }) => {
  if (!isAllowedOrigin(request)) return apiError("invalid_origin", 400);
  let id: number;
  let reason: string | null;
  try {
    const data = (await request.json()) as { id?: unknown; reason?: unknown };
    if (typeof data.id !== "number" || !Number.isInteger(data.id)) throw new Error("bad id");
    if (data.reason !== undefined && data.reason !== null && typeof data.reason !== "string") {
      throw new Error("bad reason");
    }
    id = data.id;
    reason = data.reason?.replace(/\s+/g, " ").trim().slice(0, REMOVE_REASON_MAX) || null;
  } catch {
    return apiError("invalid_request", 400);
  }
  try {
    const check = await requireMember(request, { organizer: true });
    if (!check.ok) return check.response;
    const db = getDb();
    if (!db) return unavailable();
    if (!(await removeMark(db, id, check.session.email, reason))) {
      return apiError("not_found", 404, "That mark doesn't exist, or it was already removed.");
    }
    return withCookie(json({ ok: true }), check.setCookie);
  } catch (error) {
    return serverError("attendance remove", error);
  }
};
