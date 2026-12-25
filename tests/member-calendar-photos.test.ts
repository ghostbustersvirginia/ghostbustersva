/** PRD 021: the started-event check (R1.3) and the Photos upload token (R2.2). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPhotosTokenCache,
  createAlbumPhotos,
  eventHasStarted,
  getPhotosUploadToken,
  PHOTOS_APPEND_SCOPE,
  PhotosNotConfiguredError,
} from "../src/lib/member-calendar/server/google-photos";

describe("eventHasStarted", () => {
  const now = new Date("2026-12-25T15:00:00Z"); // 10:00 in Richmond

  it("opens a timed event at its start time", () => {
    expect(eventHasStarted({ start: { dateTime: "2026-12-25T10:00:00-05:00" } }, now)).toBe(true);
    expect(eventHasStarted({ start: { dateTime: "2026-12-25T10:01:00-05:00" } }, now)).toBe(false);
  });

  it("never closes", () => {
    expect(eventHasStarted({ start: { dateTime: "2019-06-01T18:00:00-04:00" } }, now)).toBe(true);
    expect(eventHasStarted({ start: { date: "2019-06-01" } }, now)).toBe(true);
  });

  it("opens an all-day event on its first day in Richmond, not in UTC", () => {
    expect(eventHasStarted({ start: { date: "2026-12-25" } }, now)).toBe(true);
    expect(eventHasStarted({ start: { date: "2026-12-26" } }, now)).toBe(false);
    // 02:00 UTC on the 26th is still the 25th in Richmond.
    const lateEvening = new Date("2026-12-26T02:00:00Z");
    expect(eventHasStarted({ start: { date: "2026-12-26" } }, lateEvening)).toBe(false);
  });

  it("treats a missing or bad start as not started", () => {
    expect(eventHasStarted({}, now)).toBe(false);
    expect(eventHasStarted({ start: { dateTime: "soon" } }, now)).toBe(false);
  });
});

describe("getPhotosUploadToken", () => {
  const fetchMock = vi.fn();

  function tokenResponse(body: object, status = 200) {
    return new Response(JSON.stringify(body), { status });
  }

  beforeEach(() => {
    clearPhotosTokenCache();
    vi.stubEnv("GOOGLE_PHOTOS_CLIENT_ID", "client-id");
    vi.stubEnv("GOOGLE_PHOTOS_CLIENT_SECRET", "client-secret");
    vi.stubEnv("GOOGLE_PHOTOS_REFRESH_TOKEN", "refresh-token");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("exchanges the refresh token and returns the expiry", async () => {
    fetchMock.mockResolvedValue(
      tokenResponse({ access_token: "at-1", expires_in: 3599, scope: PHOTOS_APPEND_SCOPE }),
    );
    const token = await getPhotosUploadToken(1_000_000);
    expect(token).toEqual({ accessToken: "at-1", expiresAt: 1_000_000 + 3_599_000 });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(new URLSearchParams(init.body as URLSearchParams))).toEqual({
      client_id: "client-id",
      client_secret: "client-secret",
      refresh_token: "refresh-token",
      grant_type: "refresh_token",
    });
  });

  it("reuses the token until five minutes before it expires", async () => {
    fetchMock
      .mockResolvedValueOnce(
        tokenResponse({ access_token: "at-1", expires_in: 3600, scope: PHOTOS_APPEND_SCOPE }),
      )
      .mockResolvedValueOnce(
        tokenResponse({ access_token: "at-2", expires_in: 3600, scope: PHOTOS_APPEND_SCOPE }),
      );
    const start = 1_000_000;
    expect((await getPhotosUploadToken(start)).accessToken).toBe("at-1");
    expect((await getPhotosUploadToken(start + 54 * 60_000)).accessToken).toBe("at-1");
    expect((await getPhotosUploadToken(start + 55 * 60_000)).accessToken).toBe("at-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refuses a token with any scope beyond appendonly", async () => {
    fetchMock.mockResolvedValue(
      tokenResponse({
        access_token: "at-wide",
        expires_in: 3600,
        scope: `${PHOTOS_APPEND_SCOPE} https://www.googleapis.com/auth/photoslibrary`,
      }),
    );
    await expect(getPhotosUploadToken()).rejects.toThrow(/unexpected scopes/);
  });

  it("reports Google's error code without the response body", async () => {
    fetchMock.mockResolvedValue(
      tokenResponse({ error: "invalid_grant", error_description: "Token has been revoked." }, 400),
    );
    const error = await getPhotosUploadToken().catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Google Photos token refresh failed (400 invalid_grant)");
  });

  it("throws PhotosNotConfiguredError without credentials", async () => {
    vi.stubEnv("GOOGLE_PHOTOS_REFRESH_TOKEN", "");
    await expect(getPhotosUploadToken()).rejects.toBeInstanceOf(PhotosNotConfiguredError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("createAlbumPhotos", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const photos = [
    { uploadToken: "u1", fileName: "a.jpg", description: "d" },
    { uploadToken: "u2", fileName: "b.jpg", description: "d" },
    { uploadToken: "u3", fileName: "c.jpg", description: "d" },
  ];

  it("sends one batch to the album and reports each photo by upload token", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          newMediaItemResults: [
            { uploadToken: "u2", status: { code: 3, message: "Failed: bad image" } },
            {
              uploadToken: "u1",
              status: { message: "Success" },
              mediaItem: { id: "m1", productUrl: "https://photos/m1" },
            },
          ],
        }),
      ),
    );
    expect(await createAlbumPhotos("at", "album-1", photos)).toEqual([
      { uploadToken: "u1", ok: true, mediaItemId: "m1", productUrl: "https://photos/m1" },
      { uploadToken: "u2", ok: false, message: "Failed: bad image" },
      { uploadToken: "u3", ok: false, message: "Google didn't add this photo." },
    ]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate");
    expect(init.headers.Authorization).toBe("Bearer at");
    expect(JSON.parse(init.body)).toEqual({
      albumId: "album-1",
      newMediaItems: photos.map((p) => ({
        description: "d",
        simpleMediaItem: { uploadToken: p.uploadToken, fileName: p.fileName },
      })),
    });
  });

  it("throws when the whole call fails", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            status: "INVALID_ARGUMENT",
            message: "No permission to add media items to this album.",
          },
        }),
        { status: 400 },
      ),
    );
    await expect(createAlbumPhotos("at", "album-1", photos)).rejects.toThrow(
      /400 INVALID_ARGUMENT/,
    );
  });

  it("tries each photo alone when one bad upload token fails the batch", async () => {
    const badToken = () =>
      new Response(
        JSON.stringify({
          error: {
            status: "INVALID_ARGUMENT",
            message: "Request must contain a valid upload token.",
          },
        }),
        { status: 400 },
      );
    const added = (token: string) =>
      new Response(
        JSON.stringify({
          newMediaItemResults: [
            {
              uploadToken: token,
              mediaItem: { id: `m-${token}`, productUrl: `https://p/${token}` },
            },
          ],
        }),
      );
    fetchMock
      .mockResolvedValueOnce(badToken()) // the batch
      .mockResolvedValueOnce(added("u1"))
      .mockResolvedValueOnce(badToken()) // u2 alone
      .mockResolvedValueOnce(added("u3"));
    expect(await createAlbumPhotos("at", "album-1", photos)).toEqual([
      { uploadToken: "u1", ok: true, mediaItemId: "m-u1", productUrl: "https://p/u1" },
      { uploadToken: "u2", ok: false, message: "Request must contain a valid upload token." },
      { uploadToken: "u3", ok: true, mediaItemId: "m-u3", productUrl: "https://p/u3" },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const lone = JSON.parse(fetchMock.mock.calls[2][1].body);
    expect(lone.newMediaItems).toHaveLength(1);
  });

  it("does nothing for no photos and refuses more than 50", async () => {
    expect(await createAlbumPhotos("at", "album-1", [])).toEqual([]);
    const many = Array.from({ length: 51 }, (_, n) => ({ ...photos[0], uploadToken: `u${n}` }));
    await expect(createAlbumPhotos("at", "album-1", many)).rejects.toThrow(/50/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
