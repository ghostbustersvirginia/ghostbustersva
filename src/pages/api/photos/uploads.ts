/**
 * An event's photo upload log (PRD 021, R6.4, R6.5).
 *  GET ?event=<eventId> → PhotoUploadsResponse
 *
 * Every member gets the total; organizers also get the entries, which hold
 * members' emails.
 */
import type { APIRoute } from "astro";
import { memberEnv } from "../../../lib/member-calendar/server/env";
import {
  apiError,
  json,
  requireMember,
  serverError,
  withCookie,
} from "../../../lib/member-calendar/server/http";
import { readPhotoUploads, readPhotoUploadTotal } from "../../../lib/member-calendar/server/store";
import type { PhotoUploadsResponse } from "../../../lib/member-calendar/photos";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  let check;
  try {
    check = await requireMember(request);
  } catch (error) {
    return serverError("session check", error);
  }
  if (!check.ok) return check.response;
  const { session, setCookie } = check;

  const eventId = new URL(request.url).searchParams.get("event")?.trim() ?? "";
  if (!eventId || eventId.length > 1024) {
    return withCookie(apiError("invalid_request", 400), setCookie);
  }

  const [total, entries] = await Promise.all([
    readPhotoUploadTotal(eventId),
    session.isOrganizer ? readPhotoUploads(eventId) : Promise.resolve(undefined),
  ]);
  return withCookie(
    json({
      ok: true,
      total,
      ...(entries ? { entries } : {}),
      albumUrl: memberEnv.photosAlbumUrl() ?? null,
    } satisfies PhotoUploadsResponse),
    setCookie,
  );
};
