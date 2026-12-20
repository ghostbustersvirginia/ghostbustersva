/** PRD 019, R3: POST /api/calendar/event-create checks and error mapping. */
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
vi.mock("../src/lib/member-calendar/server/event-create-service", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/lib/member-calendar/server/event-create-service")>();
  return {
    ...actual,
    createCalendarEvent: async (input: unknown) => {
      state.calls.push(input);
      if (state.error) throw state.error;
      return state.outcome;
    },
  };
});

import { POST } from "../src/pages/api/calendar/event-create";
import {
  EventIdTakenError,
  PartialCreateError,
} from "../src/lib/member-calendar/server/event-create-service";
import { apiError } from "../src/lib/member-calendar/server/http";

const ID = "0123456789abcdef0123456789abcdef";
const EVENT = {
  eventId: ID,
  title: "RVA - Picnic",
  when: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
  location: "Maymont",
  description: "",
  image: false,
};

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

function post(
  event: unknown = EVENT,
  origin = "https://ghostbustersva.com",
  image: Uint8Array<ArrayBuffer> | null = null,
) {
  const form = new FormData();
  form.set("event", typeof event === "string" ? event : JSON.stringify(event));
  if (image) form.set("image", new Blob([image]), "a.jpg");
  const request = new Request("https://ghostbustersva.com/api/calendar/event-create", {
    method: "POST",
    headers: { origin },
    body: form,
  });
  return POST({ request } as Parameters<typeof POST>[0]) as Promise<Response>;
}

beforeEach(() => {
  state.check = { ok: true, session: { email: "officer@gmail.com" }, setCookie: null };
  state.limited = false;
  state.outcome = { event: { id: ID }, days: [{ id: ID }], imageSharing: "not-needed" };
  state.error = null;
  state.calls.length = 0;
  vi.stubEnv("EVENT_IMAGES_FOLDER_ID", "folder-1");
});

describe("POST /api/calendar/event-create", () => {
  it("creates and returns the event", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      event: { id: ID },
      days: [{ id: ID }],
      imageSharing: "not-needed",
    });
    expect(state.calls).toEqual([
      { request: EVENT, creator: { email: "officer@gmail.com" }, image: undefined },
    ]);
  });

  it("refuses other origins before anything else", async () => {
    expect((await post(EVENT, "https://evil.example")).status).toBe(400);
    expect(state.calls).toEqual([]);
  });

  it("refuses members who aren't editors (R1.2)", async () => {
    state.check = { ok: false, response: apiError("forbidden", 403) };
    expect((await post()).status).toBe(403);
    expect(state.calls).toEqual([]);
  });

  it("rate limits (R3.8)", async () => {
    state.limited = true;
    expect((await post()).status).toBe(429);
    expect(state.calls).toEqual([]);
  });

  it("refuses bad requests with the reason", async () => {
    const res = await post({ ...EVENT, title: " " });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_event", message: "Add a title." });
    expect((await post("not json")).status).toBe(400);
    expect(state.calls).toEqual([]);
  });

  it("passes the checked image along", async () => {
    const res = await post({ ...EVENT, image: true }, undefined, JPEG);
    expect(res.status).toBe(200);
    expect(state.calls).toEqual([
      expect.objectContaining({ image: { bytes: JPEG, mimeType: "image/jpeg" } }),
    ]);
  });

  it("refuses an image part the request didn't mention, or a missing one", async () => {
    expect((await post(EVENT, undefined, JPEG)).status).toBe(400);
    expect((await post({ ...EVENT, image: true })).status).toBe(400);
    expect(state.calls).toEqual([]);
  });

  it("refuses files that aren't PNG or JPEG", async () => {
    const res = await post({ ...EVENT, image: true }, undefined, new Uint8Array([1, 2, 3, 4]));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ message: "Choose a PNG or JPEG image." });
  });

  it("refuses images when the image folder isn't set up (R1.3)", async () => {
    vi.stubEnv("EVENT_IMAGES_FOLDER_ID", "");
    const res = await post({ ...EVENT, image: true }, undefined, JPEG);
    expect(res.status).toBe(400);
    expect(state.calls).toEqual([]);
  });

  it("says when the ID is taken", async () => {
    state.error = new EventIdTakenError();
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "event_id_taken" });
  });

  it("says how many days were added when a later day fails (R5.7)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.error = new PartialCreateError(1, 3, new Error("google down"));
    const res = await post();
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      error: "partly_created",
      message: "Only 1 of 3 days were added. Click Create event again to add the rest.",
    });
  });

  it("hides unexpected errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.error = new Error("google down");
    const res = await post();
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toContain("google down");
  });
});
