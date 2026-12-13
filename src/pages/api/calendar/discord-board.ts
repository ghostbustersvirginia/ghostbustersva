/**
 * "Update Discord Calendar" (PRD 016, R4.1): officers refresh the three event
 * lists in #events-calendar. 5 runs per 10 minutes across all officers.
 *  POST (no body)
 */
import type { APIRoute } from "astro";
import {
  CalendarBoardDisabledError,
  refreshCalendarBoard,
} from "../../../lib/member-calendar/server/discord-calendar-board";
import {
  apiError,
  isAllowedOrigin,
  json,
  requireMember,
  serverError,
  withCookie,
} from "../../../lib/member-calendar/server/http";
import type { CalendarBoardResponse } from "../../../lib/member-calendar/types";
import { checkRateLimit } from "../../../lib/rate-limit";

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (!isAllowedOrigin(request)) return apiError("invalid_origin", 400);

  let check;
  try {
    check = await requireMember(request, { organizer: true });
  } catch (error) {
    return serverError("session check", error);
  }
  if (!check.ok) return check.response;
  const { setCookie } = check;

  const { limited } = await checkRateLimit("discord-calendar-board", { max: 5, windowMinutes: 10 });
  if (limited) {
    return withCookie(
      apiError("rate_limited", 429, "The Discord calendar was just updated. Try again soon."),
      setCookie,
    );
  }

  try {
    const result = await refreshCalendarBoard();
    return withCookie(json({ ok: true, ...result } satisfies CalendarBoardResponse), setCookie);
  } catch (error) {
    if (error instanceof CalendarBoardDisabledError) {
      return withCookie(
        apiError("not_configured", 503, "The Discord calendar isn't set up."),
        setCookie,
      );
    }
    console.error("[member-calendar] discord-board:", error);
    return withCookie(
      apiError("server_error", 502, "Couldn't update the Discord calendar. Try again later."),
      setCookie,
    );
  }
};
