/**
 * Daily Vercel cron: refreshes the three event lists in #events-calendar, so
 * events move between sections as dates pass (PRD 016, R4.5).
 */
import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import {
  CalendarBoardDisabledError,
  refreshCalendarBoard,
} from "../../../lib/member-calendar/server/discord-calendar-board";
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

  try {
    return json({ ok: true, ...(await refreshCalendarBoard()) });
  } catch (error) {
    // Not set up in this environment: nothing to do, and not a failure.
    if (error instanceof CalendarBoardDisabledError) return json({ ok: true, skipped: true });
    console.error("[discord] calendar-board cron failed:", error);
    return json({ ok: false }, 500);
  }
};
