/**
 * A short-lived Google Photos upload token for one event (PRD 021, R2).
 *  POST { eventId } → { ok, accessToken, expiresAt }
 *
 * The browser uploads photo bytes straight to Google with this token; the
 * token is appendonly, so it can't read, change or delete anything.
 */
import type { APIRoute } from "astro";
import { memberEnv } from "../../../lib/member-calendar/server/env";
import {
  checkUploadEvent,
  getPhotosUploadToken,
} from "../../../lib/member-calendar/server/google-photos";
import {
  apiError,
  isAllowedOrigin,
  json,
  requireMember,
  serverError,
  withCookie,
} from "../../../lib/member-calendar/server/http";
import { checkRateLimit } from "../../../lib/rate-limit";

export const prerender = false;

export interface UploadTokenResponse {
  ok: true;
  accessToken: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

export const POST: APIRoute = async ({ request }) => {
  if (!isAllowedOrigin(request)) return apiError("invalid_origin", 400);

  let check;
  try {
    check = await requireMember(request);
  } catch (error) {
    return serverError("session check", error);
  }
  if (!check.ok) return check.response;
  const { session, setCookie } = check;

  if (!memberEnv.photosEnabled()) {
    return withCookie(
      apiError("not_configured", 503, "Photo uploads aren't set up yet."),
      setCookie,
    );
  }

  const { limited } = await checkRateLimit(`photos-token:${session.email}`, {
    max: 10,
    windowMinutes: 60,
  });
  if (limited) {
    return withCookie(
      apiError("rate_limited", 429, "That's a lot of uploads for one hour. Try again later."),
      setCookie,
    );
  }

  let body: { eventId?: unknown };
  try {
    body = await request.json();
  } catch {
    return withCookie(apiError("invalid_request", 400), setCookie);
  }
  const eventId = typeof body.eventId === "string" ? body.eventId.trim() : "";
  if (!eventId) return withCookie(apiError("invalid_request", 400), setCookie);

  try {
    const event = await checkUploadEvent(eventId);
    if (!event.ok) {
      return withCookie(
        event.reason === "not_found"
          ? apiError("not_found", 404, "This event doesn't exist.")
          : apiError("event_not_started", 409, "Photos open when the event starts."),
        setCookie,
      );
    }
    const { accessToken, expiresAt } = await getPhotosUploadToken();
    return withCookie(
      json({ ok: true, accessToken, expiresAt } satisfies UploadTokenResponse),
      setCookie,
    );
  } catch (error) {
    return withCookie(serverError("photos upload token", error), setCookie);
  }
};
