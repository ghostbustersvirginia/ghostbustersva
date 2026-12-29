/**
 * Daily Vercel cron: refreshes the three event lists in #events-calendar, so
 * events move between sections as dates pass (PRD 016, R4.5), and asks for
 * photos in the threads of events that ended in the last day (PRD 021).
 */
import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import {
  CalendarBoardDisabledError,
  refreshCalendarBoard,
} from "../../../lib/member-calendar/server/discord-calendar-board";
import { postPhotoPrompts } from "../../../lib/member-calendar/server/discord-photo-prompts";
import { memberEnv } from "../../../lib/member-calendar/server/env";
import { json } from "../../../lib/member-calendar/server/http";

export const prerender = false;

function authorized(request: Request): boolean {
  const secret = memberEnv.cronSecret();
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export const GET: APIRoute = async ({ request }) => {
  if (!authorized(request)) return new Response(null, { status: 401 });

  // Independent of the board: one failing doesn't stop the other.
  let photoPrompts: unknown;
  try {
    photoPrompts = await postPhotoPrompts();
  } catch (error) {
    console.error("[discord] photo prompts failed:", error);
    photoPrompts = "failed";
  }

  try {
    return json({ ok: photoPrompts !== "failed", ...(await refreshCalendarBoard()), photoPrompts });
  } catch (error) {
    // Not set up in this environment: nothing to do, and not a failure.
    if (error instanceof CalendarBoardDisabledError) {
      return json({ ok: photoPrompts !== "failed", skipped: true, photoPrompts });
    }
    console.error("[discord] calendar-board cron failed:", error);
    return json({ ok: false, photoPrompts }, 500);
  }
};
