/** PRD 021, R4.3, R6: POST /api/photos/create and GET /api/photos/uploads. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  check: null as unknown,
  limited: false,
  eventCheck: null as unknown,
  created: null as unknown,
  createCalls: [] as { albumId: string; photos: unknown[] }[],
  logged: [] as { eventId: string; entry: Record<string, unknown> }[],
  appendTotal: 5 as number | null,
  storedTotal: 3,
  entries: [{ id: 7, at: "2026-12-25T18:00:00Z", email: "m@gmail.com" }],
  nextBefore: null as number | null,
  readOptions: [] as unknown[],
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
  checkRateLimit: async () => ({ limited: state.limited }),
}));
vi.mock("../src/lib/member-calendar/server/google-photos", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/google-photos")>()),
  checkUploadEvent: async () => state.eventCheck,
  getPhotosUploadToken: async () => ({ accessToken: "at", expiresAt: 0 }),
  createAlbumPhotos: async (_token: string, albumId: string, photos: unknown[]) => {
    state.createCalls.push({ albumId, photos });
    if (state.created instanceof Error) throw state.created;
    return state.created;
  },
}));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  appendPhotoUpload: async (eventId: string, entry: Record<string, unknown>) => {
    state.logged.push({ eventId, entry });
    return state.appendTotal;
  },
  readPhotoUploadTotal: async () => state.storedTotal,
  readPhotoUploads: async (_eventId: string, options: unknown) => {
    state.readOptions.push(options);
    return { entries: state.entries, nextBefore: state.nextBefore };
  },
}));

import { POST } from "../src/pages/api/photos/create";
import { GET } from "../src/pages/api/photos/uploads";
import { apiError } from "../src/lib/member-calendar/server/http";

const ITEMS = [
  { uploadToken: "u1", fileName: "IMG_1.HEIC" },
  { uploadToken: "u2", fileName: "../../etc/IMG_2.jpg" },
];

function post(body: unknown = { eventId: "e1", note: " Group shot ", items: ITEMS }) {
  const request = new Request("https://ghostbustersva.com/api/photos/create", {
    method: "POST",
    headers: { origin: "https://ghostbustersva.com", "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return POST({ request } as Parameters<typeof POST>[0]) as Promise<Response>;
}

function get(event = "e1", extra: Record<string, string> = {}) {
  const request = new Request(
    `https://ghostbustersva.com/api/photos/uploads?${new URLSearchParams({ event, ...extra })}`,
  );
  return GET({ request } as Parameters<typeof GET>[0]) as Promise<Response>;
}

beforeEach(() => {
  state.check = {
    ok: true,
    session: { email: "pat@gmail.com", name: "Pat Member", isOrganizer: false },
    setCookie: null,
  };
  state.limited = false;
  state.eventCheck = {
    ok: true,
    event: { id: "e1", summary: "Holiday Parade", start: { date: "2026-12-20" } },
  };
  state.created = [
    { uploadToken: "u1", ok: true, mediaItemId: "m1", productUrl: "https://photos/m1" },
    { uploadToken: "u2", ok: false, message: "Failed: bad image" },
  ];
  state.createCalls.length = 0;
  state.logged.length = 0;
  state.appendTotal = 5;
  state.storedTotal = 3;
  state.nextBefore = null;
  state.readOptions.length = 0;
  vi.stubEnv("GOOGLE_PHOTOS_CLIENT_ID", "id");
  vi.stubEnv("GOOGLE_PHOTOS_CLIENT_SECRET", "secret");
  vi.stubEnv("GOOGLE_PHOTOS_REFRESH_TOKEN", "refresh");
  vi.stubEnv("GOOGLE_PHOTOS_ALBUM_ID", "album-1");
  vi.stubEnv("GOOGLE_PHOTOS_ALBUM_URL", "https://photos.app.goo.gl/abc");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/photos/create", () => {
  it("adds the photos with a server-built description and reports each one", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      results: [
        { uploadToken: "u1", ok: true },
        { uploadToken: "u2", ok: false, message: "Failed: bad image" },
      ],
      added: 1,
      failed: 1,
      total: 5,
    });
    const description = "Holiday Parade — Dec 20, 2026\nUploaded by Pat Member\nGroup shot";
    expect(state.createCalls).toEqual([
      {
        albumId: "album-1",
        photos: [
          { uploadToken: "u1", fileName: "IMG_1.HEIC", description },
          { uploadToken: "u2", fileName: "IMG_2.jpg", description },
        ],
      },
    ]);
  });

  it("logs the added photos only, with who and the note (R6.1)", async () => {
    await post();
    expect(state.logged).toEqual([
      {
        eventId: "e1",
        entry: {
          at: expect.any(String),
          email: "pat@gmail.com",
          name: "Pat Member",
          note: "Group shot",
          photos: [{ fileName: "IMG_1.HEIC", mediaItemId: "m1", productUrl: "https://photos/m1" }],
          failed: 1,
        },
      },
    ]);
  });

  it("doesn't log a batch where nothing was added, and reports the stored total", async () => {
    state.created = [{ uploadToken: "u1", ok: false, message: "no" }];
    const res = await post({ eventId: "e1", items: [ITEMS[0]] });
    expect(await res.json()).toMatchObject({ added: 0, failed: 1, total: 3 });
    expect(state.logged).toEqual([]);
  });

  it("still succeeds when the log can't be written", async () => {
    state.appendTotal = null;
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ added: 1, total: 3 });
  });

  it("gives each photo its own caption and logs it (R3.7)", async () => {
    state.created = [
      { uploadToken: "u1", ok: true, mediaItemId: "m1", productUrl: "https://photos/m1" },
      { uploadToken: "u2", ok: true, mediaItemId: "m2", productUrl: "https://photos/m2" },
    ];
    await post({
      eventId: "e1",
      note: "Downtown",
      items: [
        { uploadToken: "u1", fileName: "a.jpg", caption: "  Ecto-1 leading  " },
        { uploadToken: "u2", fileName: "b.jpg", caption: "x".repeat(400) },
      ],
    });
    const [first, second] = state.createCalls[0].photos as { description: string }[];
    expect(first.description).toBe(
      "Holiday Parade — Dec 20, 2026\nUploaded by Pat Member\nEcto-1 leading\nDowntown",
    );
    expect(second.description).toContain(`${"x".repeat(300)}\nDowntown`);
    expect(second.description).not.toContain("x".repeat(301));
    const photos = state.logged[0].entry.photos as { caption?: string }[];
    expect(photos.map((p) => p.caption)).toEqual(["Ecto-1 leading", "x".repeat(300)]);
  });

  it("leaves captions out of the description and log when there are none", async () => {
    await post();
    const photos = state.logged[0].entry.photos as object[];
    expect(photos[0]).not.toHaveProperty("caption");
  });

  it("uses the event's title without the chapter prefix", async () => {
    state.eventCheck = {
      ok: true,
      event: { id: "e1", summary: "RVA - Food Drive", start: { date: "2026-12-20" } },
    };
    await post();
    const photos = state.createCalls[0].photos as { description: string }[];
    expect(photos[0].description.split("\n")[0]).not.toMatch(/^RVA/);
  });

  it("refuses signed-out, unconfigured and rate-limited requests", async () => {
    state.check = { ok: false, response: apiError("unauthorized", 401) };
    expect((await post()).status).toBe(401);

    state.check = { ok: true, session: { email: "p@gmail.com", name: "P" }, setCookie: null };
    vi.stubEnv("GOOGLE_PHOTOS_ALBUM_ID", "");
    expect((await post()).status).toBe(503);

    vi.stubEnv("GOOGLE_PHOTOS_ALBUM_ID", "album-1");
    state.limited = true;
    expect((await post()).status).toBe(429);
    expect(state.createCalls).toEqual([]);
  });

  it("refuses bad bodies", async () => {
    expect((await post("{nope")).status).toBe(400);
    expect((await post({ eventId: "e1", items: [] })).status).toBe(400);
    expect((await post({ items: ITEMS })).status).toBe(400);
    expect((await post({ eventId: "e1", items: [{ fileName: "a.jpg" }] })).status).toBe(400);
    const tooMany = Array.from({ length: 51 }, (_, n) => ({ uploadToken: `u${n}`, fileName: "a" }));
    expect((await post({ eventId: "e1", items: tooMany })).status).toBe(400);
    expect(state.createCalls).toEqual([]);
  });

  it("answers 404 and 409 for missing and future events", async () => {
    state.eventCheck = { ok: false, reason: "not_found" };
    expect((await post()).status).toBe(404);
    state.eventCheck = { ok: false, reason: "not_started" };
    expect((await post()).status).toBe(409);
    expect(state.createCalls).toEqual([]);
  });

  it("answers 502 when batchCreate fails as a whole", async () => {
    state.created = new Error("Google Photos batchCreate failed (400 INVALID_ARGUMENT)");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post()).status).toBe(502);
    expect(state.logged).toEqual([]);
  });
});

describe("GET /api/photos/uploads", () => {
  it("gives members the total and album link, without the log", async () => {
    const res = await get();
    expect(await res.json()).toEqual({
      ok: true,
      total: 3,
      albumUrl: "https://photos.app.goo.gl/abc",
    });
  });

  it("gives organizers the log too (R6.4)", async () => {
    state.check = {
      ok: true,
      session: { email: "o@gmail.com", name: "Officer", isOrganizer: true },
      setCookie: null,
    };
    expect(await (await get()).json()).toMatchObject({
      total: 3,
      entries: state.entries,
      nextBefore: null,
    });
  });

  it("pages organizers' entries with ?before (PRD 022, R3.3)", async () => {
    state.check = {
      ok: true,
      session: { email: "o@gmail.com", name: "Officer", isOrganizer: true },
      setCookie: null,
    };
    state.nextBefore = 3;
    expect(await (await get("e1", { before: "7" })).json()).toMatchObject({ nextBefore: 3 });
    expect(state.readOptions).toEqual([{ before: 7 }]);
    for (const before of ["0", "-1", "abc", "1.5"]) {
      expect((await get("e1", { before })).status).toBe(400);
    }
  });

  it("refuses signed-out requests and a missing event", async () => {
    expect((await get("")).status).toBe(400);
    state.check = { ok: false, response: apiError("unauthorized", 401) };
    expect((await get()).status).toBe(401);
  });
});
