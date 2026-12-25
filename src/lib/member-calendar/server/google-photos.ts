/**
 * Google Photos for event photo uploads (PRD 021).
 *
 * The Photos Library API refuses service accounts, so uploads act as
 * calendar-automation@ through a refresh token granted only the appendonly
 * scope (docs/PHOTOS_SETUP.md). Members' browsers upload the bytes themselves
 * with a short-lived token from here (R2).
 */
import { memberEnv } from "./env";
import { getCalendarEvent, type GoogleEvent } from "./google-api";
import { photosOpen } from "../photos";

export const PHOTOS_APPEND_SCOPE = "https://www.googleapis.com/auth/photoslibrary.appendonly";

/** A token is handed out only while it has at least this long left (R2.2). */
const MIN_TOKEN_LIFE_MS = 5 * 60_000;

export class PhotosNotConfiguredError extends Error {
  constructor() {
    super("Photo uploads aren't set up");
    this.name = "PhotosNotConfiguredError";
  }
}

export interface PhotosToken {
  accessToken: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

let cached: PhotosToken | null = null;

/** For tests. */
export function clearPhotosTokenCache(): void {
  cached = null;
}

/**
 * An appendonly access token for calendar-automation@, cached until five
 * minutes before it expires. Never log the result.
 */
export async function getPhotosUploadToken(now = Date.now()): Promise<PhotosToken> {
  if (cached && cached.expiresAt - MIN_TOKEN_LIFE_MS > now) return cached;

  const clientId = memberEnv.photosClientId();
  const clientSecret = memberEnv.photosClientSecret();
  const refreshToken = memberEnv.photosRefreshToken();
  if (!clientId || !clientSecret || !refreshToken) throw new PhotosNotConfiguredError();

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
  };
  if (!res.ok || !body.access_token) {
    // Google's error code only (e.g. invalid_grant): the body could echo credentials.
    throw new Error(
      `Google Photos token refresh failed (${res.status} ${body.error ?? ""})`.trim(),
    );
  }
  // A token with wider access must never reach a browser.
  const scopes = (body.scope ?? "").split(" ").filter(Boolean);
  if (scopes.length !== 1 || scopes[0] !== PHOTOS_APPEND_SCOPE) {
    throw new Error(`Google Photos token has unexpected scopes: ${scopes.join(", ") || "none"}`);
  }

  cached = { accessToken: body.access_token, expiresAt: now + (body.expires_in ?? 3600) * 1000 };
  return cached;
}

/** Whether uploads are open (R1.3); see `photosOpen`. */
export function eventHasStarted(event: Pick<GoogleEvent, "start">, now = new Date()): boolean {
  return photosOpen(event.start?.dateTime ?? event.start?.date, now);
}

/** The event's start as the shared helpers take it: ISO date-time or YYYY-MM-DD. */
export function eventStart(event: Pick<GoogleEvent, "start">): string {
  return event.start?.dateTime ?? event.start?.date ?? "";
}

export type UploadEventCheck =
  { ok: true; event: GoogleEvent } | { ok: false; reason: "not_found" | "not_started" };

/** The event photos are uploaded for, if it exists and has started. */
export async function checkUploadEvent(
  eventId: string,
  now = new Date(),
): Promise<UploadEventCheck> {
  const event = await getCalendarEvent(memberEnv.calendarId(), eventId);
  if (!event) return { ok: false, reason: "not_found" };
  if (!eventHasStarted(event, now)) return { ok: false, reason: "not_started" };
  return { ok: true, event };
}

export interface NewPhoto {
  uploadToken: string;
  fileName: string;
  description: string;
}

export interface CreatedPhoto {
  uploadToken: string;
  ok: boolean;
  message?: string;
  mediaItemId?: string;
  productUrl?: string;
}

export class PhotosApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly googleMessage: string,
    message: string,
  ) {
    super(message);
    this.name = "PhotosApiError";
  }
}

async function batchCreate(
  accessToken: string,
  albumId: string,
  photos: NewPhoto[],
): Promise<CreatedPhoto[]> {
  const res = await fetch("https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      albumId,
      newMediaItems: photos.map((p) => ({
        description: p.description,
        simpleMediaItem: { uploadToken: p.uploadToken, fileName: p.fileName },
      })),
    }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    newMediaItemResults?: {
      uploadToken?: string;
      status?: { code?: number; message?: string };
      mediaItem?: { id?: string; productUrl?: string };
    }[];
    error?: { status?: string; message?: string };
  };
  if (!res.ok) {
    const googleMessage = body.error?.message ?? "";
    throw new PhotosApiError(
      res.status,
      googleMessage,
      `Google Photos batchCreate failed (${res.status} ${body.error?.status ?? ""}: ${googleMessage})`,
    );
  }
  const byToken = new Map((body.newMediaItemResults ?? []).map((r) => [r.uploadToken, r]));
  return photos.map(({ uploadToken }) => {
    const result = byToken.get(uploadToken);
    const ok = Boolean(result?.mediaItem?.id) && !result?.status?.code;
    return ok
      ? {
          uploadToken,
          ok,
          mediaItemId: result!.mediaItem!.id,
          productUrl: result!.mediaItem!.productUrl ?? "",
        }
      : { uploadToken, ok, message: result?.status?.message || "Google didn't add this photo." };
  });
}

/**
 * Turns upload tokens into photos in the album (mediaItems:batchCreate, at
 * most 50). Google reports each photo separately, except that one invalid or
 * expired upload token makes it refuse the whole batch with a 400; then each
 * photo is tried on its own, so only the bad ones fail. Other failures of the
 * whole call (bad album, bad access token) throw.
 */
export async function createAlbumPhotos(
  accessToken: string,
  albumId: string,
  photos: NewPhoto[],
): Promise<CreatedPhoto[]> {
  if (photos.length === 0) return [];
  if (photos.length > 50) throw new Error("batchCreate takes at most 50 photos");
  try {
    return await batchCreate(accessToken, albumId, photos);
  } catch (error) {
    const badItem =
      error instanceof PhotosApiError &&
      error.status === 400 &&
      /upload token/i.test(error.googleMessage);
    if (!badItem) throw error;
    if (photos.length === 1) {
      return [{ uploadToken: photos[0].uploadToken, ok: false, message: error.googleMessage }];
    }
    const results: CreatedPhoto[] = [];
    for (const photo of photos) {
      results.push(...(await createAlbumPhotos(accessToken, albumId, [photo])));
    }
    return results;
  }
}
