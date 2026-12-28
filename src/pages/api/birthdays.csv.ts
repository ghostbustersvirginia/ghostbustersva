/**
 * The officers' birthday list as CSV (PRD 024, R5.3), like late-changes.csv.
 * Organizers only. Rows by upcoming birthday, today's first.
 */
import type { APIRoute } from "astro";
import { getDb } from "../../lib/db/client";
import { listBirthdayProfiles } from "../../lib/db/profiles";
import { clubDate } from "../../lib/member-calendar/profile";
import { apiError, requireMember, serverError } from "../../lib/member-calendar/server/http";
import { memberEnv } from "../../lib/member-calendar/server/env";
import { birthdayEntries, birthdaysToCsv } from "../../lib/member-calendar/server/profiles";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  try {
    const check = await requireMember(request, { organizer: true });
    if (!check.ok) return check.response;
    const db = getDb();
    if (!db) {
      return apiError("profiles_unavailable", 503, "Profiles aren't available right now.");
    }
    const now = Date.now();
    const entries = birthdayEntries(await listBirthdayProfiles(db), now);
    const csv = birthdaysToCsv(entries, memberEnv.siteOrigin());
    const headers = new Headers({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="gbva-birthdays-${clubDate(now)}.csv"`,
      "Cache-Control": "private, no-store",
    });
    if (check.setCookie) headers.append("Set-Cookie", check.setCookie);
    return new Response(csv, { status: 200, headers });
  } catch (error) {
    return serverError("birthdays csv", error);
  }
};
