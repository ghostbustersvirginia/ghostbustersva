/**
 * The officers' birthday list (PRD 024, R5.3). Organizers only.
 *  GET → { ok, today, birthdays }, by upcoming birthday, today's first.
 */
import type { APIRoute } from "astro";
import { getDb } from "../../lib/db/client";
import { listBirthdayProfiles } from "../../lib/db/profiles";
import { clubDate, type BirthdaysResponse } from "../../lib/member-calendar/profile";
import {
  apiError,
  json,
  requireMember,
  serverError,
  withCookie,
} from "../../lib/member-calendar/server/http";
import { birthdayEntries } from "../../lib/member-calendar/server/profiles";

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
    const body: BirthdaysResponse = {
      ok: true,
      today: clubDate(now),
      birthdays: birthdayEntries(await listBirthdayProfiles(db), now),
    };
    return withCookie(json(body), check.setCookie);
  } catch (error) {
    return serverError("birthdays", error);
  }
};
