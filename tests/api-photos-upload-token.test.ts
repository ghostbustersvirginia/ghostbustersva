/** PRD 021, R2: POST /api/photos/upload-token checks and responses. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  check: null as unknown,
  limited: false,
  limitKeys: [] as { key: string; options: unknown }[],
  eventCheck: null as unknown,
  eventIds: [] as string[],
  tokenError: null as unknown,
}));

vi.mock("../src/lib/member-calendar/server/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/http")>()),
  isAllowedOrigin: (request: Request) =>
    request.headers.get("origin") === "https://ghostbustersva.com",
  requireMember: async () => {
    if (state.check instanceof Error) throw state.check;
    return state.check;
  },
}));
vi.mock("../src/lib/rate-limit", () => ({
  checkRateLimit: async (key: string, options: unknown) => {
    state.limitKeys.push({ key, options });
    return { limited: state.limited };
  },
}));
vi.mock("../src/lib/member-calendar/server/google-photos", () => ({
  checkUploadEvent: async (eventId: string) => {
    state.eventIds.push(eventId);
    return state.eventCheck;
  },
  getPhotosUploadToken: async () => {
    if (state.tokenError) throw state.tokenError;
    return { accessToken: "ya29.upload-only", expiresAt: 1_800_000_000_000 };
  },
}));

import { POST } from "../src/pages/api/photos/upload-token";
import { apiError } from "../src/lib/member-calendar/server/http";

function post(body: unknown = { eventId: "e1" }, origin = "https://ghostbustersva.com") {
  const request = new Request("https://ghostbustersva.com/api/photos/upload-token", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return POST({ request } as Parameters<typeof POST>[0]) as Promise<Response>;
}

beforeEach(() => {
  state.check = { ok: true, session: { email: "member@gmail.com" }, setCookie: null };
  state.limited = false;
  state.limitKeys.length = 0;
  state.eventCheck = { ok: true, event: { id: "e1" } };
  state.eventIds.length = 0;
  state.tokenError = null;
  vi.stubEnv("GOOGLE_PHOTOS_CLIENT_ID", "client-id");
  vi.stubEnv("GOOGLE_PHOTOS_CLIENT_SECRET", "client-secret");
  vi.stubEnv("GOOGLE_PHOTOS_REFRESH_TOKEN", "refresh-token");
  vi.stubEnv("GOOGLE_PHOTOS_ALBUM_ID", "album-1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/photos/upload-token", () => {
  it("returns the token for a started event", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.json()).toEqual({
      ok: true,
      accessToken: "ya29.upload-only",
      expiresAt: 1_800_000_000_000,
    });
    expect(state.eventIds).toEqual(["e1"]);
  });

  it("refuses other origins before anything else", async () => {
    expect((await post({ eventId: "e1" }, "https://evil.example")).status).toBe(400);
    expect(state.eventIds).toEqual([]);
  });

  it("refuses signed-out requests", async () => {
    state.check = { ok: false, response: apiError("unauthorized", 401) };
    expect((await post()).status).toBe(401);
    expect(state.eventIds).toEqual([]);
  });

  it("answers 503 when uploads aren't set up", async () => {
    vi.stubEnv("GOOGLE_PHOTOS_ALBUM_ID", "");
    const res = await post();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "not_configured" });
    expect(state.eventIds).toEqual([]);
  });

  it("rate limits each member to 10 tokens an hour", async () => {
    state.limited = true;
    expect((await post()).status).toBe(429);
    expect(state.limitKeys).toEqual([
      { key: "photos-token:member@gmail.com", options: { max: 10, windowMinutes: 60 } },
    ]);
    expect(state.eventIds).toEqual([]);
  });

  it("refuses a missing event ID or bad JSON", async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ eventId: "  " })).status).toBe(400);
    expect((await post({ eventId: 7 })).status).toBe(400);
    expect((await post("{nope")).status).toBe(400);
  });

  it("answers 404 for an unknown event and 409 for a future one", async () => {
    state.eventCheck = { ok: false, reason: "not_found" };
    expect((await post()).status).toBe(404);
    state.eventCheck = { ok: false, reason: "not_started" };
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "event_not_started" });
  });

  it("answers 502 when Google fails, without logging a token", async () => {
    state.tokenError = new Error("Google Photos token refresh failed (400 invalid_grant)");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post()).status).toBe(502);
    expect(JSON.stringify(log.mock.calls)).not.toContain("refresh-token");
  });
});
