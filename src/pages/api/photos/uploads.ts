/**
 * An event's photo upload log (PRD 021, R6.4, R6.5).
 *  GET ?event=<eventId>[&before=<id>] → PhotoUploadsResponse
 *
 * Entries come newest first, 100 at a time; `before` (the previous response's
 * nextBefore) gives the next, older page (PRD 022, R3.3).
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

  const params = new URL(request.url).searchParams;
  const eventId = params.get("event")?.trim() ?? "";
  const beforeParam = params.get("before");
  const before = beforeParam === null ? undefined : Number(beforeParam);
  if (
    !eventId ||
    eventId.length > 1024 ||
    (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
  ) {
    return withCookie(apiError("invalid_request", 400), setCookie);
  }

  const [total, page] = await Promise.all([
    readPhotoUploadTotal(eventId),
    session.isOrganizer ? readPhotoUploads(eventId, { before }) : Promise.resolve(undefined),
  ]);
  return withCookie(
    json({
      ok: true,
      total,
      ...(page ? { entries: page.entries, nextBefore: page.nextBefore } : {}),
      albumUrl: memberEnv.photosAlbumUrl() ?? null,
    } satisfies PhotoUploadsResponse),
    setCookie,
  );
};
