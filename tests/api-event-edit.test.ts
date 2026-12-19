/** PRD 018, R4.1: POST /api/calendar/event-edit checks and error mapping. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  check: null as unknown,
  limited: false,
  outcome: null as unknown,
  error: null as unknown,
  calls: [] as unknown[],
}));

vi.mock("../src/lib/member-calendar/server/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/http")>()),
  isAllowedOrigin: (request: Request) =>
    request.headers.get("origin") === "https://ghostbustersva.com",
  requireEventEditor: async () => {
    if (state.check instanceof Error) throw state.check;
    return state.check;
  },
}));
vi.mock("../src/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ limited: state.limited }),
}));
vi.mock("../src/lib/member-calendar/server/events-service", () => ({
  normalizeForViewer: async (events: { id: string }[]) => events.map((e) => ({ id: e.id })),
}));
vi.mock("../src/lib/member-calendar/server/event-edit-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/member-calendar/server/event-edit-service")>();
  return {
    ...actual,
    seriesOwnValues: async (eventId: string, fields: string[]) => {
      state.calls.push({ eventId, fields });
      return Object.fromEntries(fields.map((f) => [f, 2]));
    },
    applyEventEdit: async (input: unknown) => {
      state.calls.push(input);
      if (state.error) throw state.error;
      return state.outcome;
    },
  };
});

import { GET, POST } from "../src/pages/api/calendar/event-edit";
import {
  EditConflictError,
  EventNotEditableError,
} from "../src/lib/member-calendar/server/event-edit-service";
import { apiError } from "../src/lib/member-calendar/server/http";

const EDIT = {
  eventId: "e1",
  scope: "single",
  notify: false,
  changes: { location: { from: "Maymont", to: "Byrd Park" } },
};

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function post(
  edit: unknown = EDIT,
  origin = "https://ghostbustersva.com",
  image: Uint8Array<ArrayBuffer> | null = null,
) {
  const form = new FormData();
  form.set("edit", typeof edit === "string" ? edit : JSON.stringify(edit));
  if (image) form.set("image", new Blob([image]), "a.jpg");
  const request = new Request("https://ghostbustersva.com/api/calendar/event-edit", {
    method: "POST",
    headers: { origin },
    body: form,
  });
  return POST({ request } as Parameters<typeof POST>[0]) as Promise<Response>;
}

beforeEach(() => {
  state.check = { ok: true, session: { email: "officer@gmail.com" }, setCookie: null };
  state.limited = false;
  state.outcome = {
    event: { id: "e1" },
    replacedOverrides: 0,
    rsvpRestore: "not-needed",
    imageSharing: "not-needed",
    notified: null,
  };
  vi.stubEnv("EVENT_IMAGES_FOLDER_ID", "folder-1");
  state.error = null;
  state.calls.length = 0;
});

describe("POST /api/calendar/event-edit", () => {
  it("saves and returns the event", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      event: { id: "e1" },
      replacedOverrides: 0,
      rsvpRestore: "not-needed",
      imageSharing: "not-needed",
      notified: null,
    });
    expect(state.calls).toEqual([{ request: { ...EDIT }, editor: { email: "officer@gmail.com" } }]);
  });

  it("refuses other origins before anything else", async () => {
    expect((await post(EDIT, "https://evil.example")).status).toBe(400);
    expect(state.calls).toEqual([]);
  });

  it("refuses members who aren't editors", async () => {
    state.check = { ok: false, response: apiError("forbidden", 403) };
    expect((await post()).status).toBe(403);
    expect(state.calls).toEqual([]);
  });

  it("answers 502 when the live editor check fails", async () => {
    state.check = new Error("groups down");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post()).status).toBe(502);
    expect(state.calls).toEqual([]);
  });

  it("rate limits", async () => {
    state.limited = true;
    expect((await post()).status).toBe(429);
  });

  it("passes notify through and returns the email counts (R6)", async () => {
    state.outcome = { ...(state.outcome as object), notified: { sent: 11, failed: 1 } };
    const res = await post({ ...EDIT, notify: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ notified: { sent: 11, failed: 1 } });
    expect(state.calls).toEqual([
      expect.objectContaining({ request: expect.objectContaining({ notify: true }) }),
    ]);
  });

  it("refuses bad edits and a stray image part", async () => {
    expect((await post("{nope")).status).toBe(400);
    expect((await post({ ...EDIT, changes: {} })).status).toBe(400);
    expect((await post(EDIT, undefined, JPEG)).status).toBe(400);
    expect(state.calls).toEqual([]);
  });

  const SET_IMAGE = { ...EDIT, changes: { image: { from: null, to: "set" } } };

  it("passes a checked image to the save (R4.8)", async () => {
    expect((await post(SET_IMAGE, undefined, JPEG)).status).toBe(200);
    expect(state.calls).toEqual([
      {
        request: SET_IMAGE,
        editor: { email: "officer@gmail.com" },
        image: { bytes: JPEG, mimeType: "image/jpeg" },
      },
    ]);
  });

  it("checks the image's bytes, not its declared type", async () => {
    const res = await post(SET_IMAGE, undefined, new TextEncoder().encode("<svg></svg>"));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ message: "Choose a PNG or JPEG image." });
    expect((await post(SET_IMAGE)).status).toBe(400);
    expect(state.calls).toEqual([]);
  });

  it("refuses images over 4 MB with 413", async () => {
    const big = new Uint8Array(4 * 1024 * 1024 + 1);
    big.set(JPEG);
    const res = await post(SET_IMAGE, undefined, big);
    expect(res.status).toBe(413);
    expect(state.calls).toEqual([]);
  });

  it("refuses image changes when the image folder isn't set up (R8.1)", async () => {
    vi.stubEnv("EVENT_IMAGES_FOLDER_ID", "");
    const res = await post(SET_IMAGE, undefined, JPEG);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ message: "Image editing isn't set up." });
  });

  it("maps a conflict to 409 with the fields and the current event", async () => {
    state.error = new EditConflictError(["location"], { id: "e1" });
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "edit_conflict",
      fields: ["location"],
      event: { id: "e1" },
    });
  });

  it("maps a personal-calendar event to 403", async () => {
    state.error = new EventNotEditableError("Edit it in Google Calendar.");
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: "Edit it in Google Calendar." });
  });
});

describe("GET /api/calendar/event-edit", () => {
  const get = (query: string) =>
    GET({
      request: new Request(`https://ghostbustersva.com/api/calendar/event-edit?${query}`),
    } as Parameters<typeof GET>[0]) as Promise<Response>;

  it("counts series overrides for the known fields only", async () => {
    const res = await get("eventId=e1&fields=location,when,attendees");
    expect(await res.json()).toEqual({ ok: true, ownValues: { location: 2 } });
    expect(state.calls).toEqual([{ eventId: "e1", fields: ["location"] }]);
  });

  it("is for editors only", async () => {
    state.check = { ok: false, response: apiError("forbidden", 403) };
    expect((await get("eventId=e1&fields=title")).status).toBe(403);
  });
});
