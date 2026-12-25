/**
 * Adds uploaded photos to the club album (PRD 021, R4.3, R6).
 *  POST { eventId, note?, items: [{ uploadToken, fileName }] } → PhotoCreateResponse
 *
 * The browser has already sent the bytes to Google; this builds each photo's
 * description from the event and the session, then calls batchCreate.
 */
import type { APIRoute } from "astro";
import { parseEventTitle } from "../../../lib/member-calendar/chapters";
import { memberEnv } from "../../../lib/member-calendar/server/env";
import {
  checkUploadEvent,
  createAlbumPhotos,
  eventStart,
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
import { appendPhotoUpload, readPhotoUploadTotal } from "../../../lib/member-calendar/server/store";
import {
  cleanCaption,
  cleanNote,
  PHOTO_LIMITS,
  photoDescription,
  type PhotoCreateItem,
  type PhotoCreateResponse,
} from "../../../lib/member-calendar/photos";
import { checkRateLimit } from "../../../lib/rate-limit";

export const prerender = false;

const MAX_UPLOAD_TOKEN_LENGTH = 4096;

/** Just the name, without folders or control characters. */
function cleanFileName(value: unknown): string {
  const name = typeof value === "string" ? (value.split(/[\\/]/).pop() ?? "") : "";
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return clean.slice(0, PHOTO_LIMITS.fileNameMax) || "photo";
}

/** Valid, de-duplicated items, or null if the list is unusable. */
function parseItems(value: unknown): PhotoCreateItem[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > PHOTO_LIMITS.maxFiles) {
    return null;
  }
  const items = new Map<string, PhotoCreateItem>();
  for (const raw of value) {
    const item = raw as { uploadToken?: unknown; fileName?: unknown; caption?: unknown } | null;
    const token = typeof item?.uploadToken === "string" ? item.uploadToken.trim() : "";
    if (!token || token.length > MAX_UPLOAD_TOKEN_LENGTH) return null;
    const caption = cleanCaption(item?.caption);
    items.set(token, {
      uploadToken: token,
      fileName: cleanFileName(item?.fileName),
      ...(caption ? { caption } : {}),
    });
  }
  return [...items.values()];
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
  const reply = (response: Response) => withCookie(response, setCookie);

  const albumId = memberEnv.photosAlbumId();
  if (!memberEnv.photosEnabled() || !albumId) {
    return reply(apiError("not_configured", 503, "Photo uploads aren't set up yet."));
  }

  const { limited } = await checkRateLimit(`photos-create:${session.email}`, {
    max: 20,
    windowMinutes: 60,
  });
  if (limited) {
    return reply(
      apiError("rate_limited", 429, "That's a lot of uploads for one hour. Try again later."),
    );
  }

  let body: { eventId?: unknown; note?: unknown; items?: unknown };
  try {
    body = await request.json();
  } catch {
    return reply(apiError("invalid_request", 400));
  }
  const eventId = typeof body.eventId === "string" ? body.eventId.trim() : "";
  const items = parseItems(body.items);
  if (!eventId || !items) return reply(apiError("invalid_request", 400));
  const note = cleanNote(body.note);

  try {
    const event = await checkUploadEvent(eventId);
    if (!event.ok) {
      return reply(
        event.reason === "not_found"
          ? apiError("not_found", 404, "This event doesn't exist.")
          : apiError("event_not_started", 409, "Photos open when the event starts."),
      );
    }

    // Built here, not taken from the browser, apart from the note and captions (R3.6).
    const describe = (caption?: string) =>
      photoDescription({
        title: parseEventTitle(event.event.summary).title,
        start: eventStart(event.event),
        memberName: session.name,
        note,
        caption,
      });
    const { accessToken } = await getPhotosUploadToken();
    const created = await createAlbumPhotos(
      accessToken,
      albumId,
      items.map(({ uploadToken, fileName, caption }) => ({
        uploadToken,
        fileName,
        description: describe(caption),
      })),
    );

    const added = created.filter((c) => c.ok);
    const failed = created.length - added.length;
    let total: number | null = null;
    if (added.length > 0) {
      const byToken = new Map(items.map((i) => [i.uploadToken, i]));
      total = await appendPhotoUpload(eventId, {
        at: new Date().toISOString(),
        email: session.email,
        name: session.name,
        note,
        photos: added.map((c) => {
          const item = byToken.get(c.uploadToken);
          return {
            fileName: item?.fileName ?? "photo",
            mediaItemId: c.mediaItemId ?? "",
            productUrl: c.productUrl ?? "",
            ...(item?.caption ? { caption: item.caption } : {}),
          };
        }),
        failed,
      });
    }
    total ??= await readPhotoUploadTotal(eventId);

    return reply(
      json({
        ok: true,
        results: created.map(({ uploadToken, ok, message }) => ({
          uploadToken,
          ok,
          ...(message ? { message } : {}),
        })),
        added: added.length,
        failed,
        total,
      } satisfies PhotoCreateResponse),
    );
  } catch (error) {
    return reply(serverError("photos create", error));
  }
};
