/**
 * Webhook for the GBVA Automation bot (PRD 016, R4.2): refreshes the three
 * event lists in #events-calendar.
 *  POST, Authorization: Bearer $DISCORD_AUTOMATION_TOKEN
 */
import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import {
  CalendarBoardDisabledError,
  refreshCalendarBoard,
} from "../../../lib/member-calendar/server/discord-calendar-board";
import { memberEnv } from "../../../lib/member-calendar/server/env";
import { apiError, json } from "../../../lib/member-calendar/server/http";
import type { CalendarBoardResponse } from "../../../lib/member-calendar/types";

export const prerender = false;

/** An unset token turns the webhook off. */
function authorized(request: Request): boolean {
  const token = memberEnv.discordAutomationToken();
  if (!token) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export const POST: APIRoute = async ({ request }) => {
  if (!authorized(request)) return apiError("unauthorized", 401);

  try {
    const result = await refreshCalendarBoard();
    return json({ ok: true, ...result } satisfies CalendarBoardResponse);
  } catch (error) {
    if (error instanceof CalendarBoardDisabledError) return apiError("not_configured", 503);
    console.error("[discord] calendar-board webhook:", error);
    return apiError("server_error", 502);
  }
};
