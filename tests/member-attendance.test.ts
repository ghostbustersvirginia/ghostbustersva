/**
 * PRD 024 phase 5: marking attendance (R7) and the officers' review (R8).
 * Neon is an in-memory PGlite database; Google Photos and the session are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  check: null as unknown,
  created: null as unknown,
  createCalls: 0,
}));

vi.mock("../src/lib/member-calendar/server/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/http")>()),
  isAllowedOrigin: (request: Request) =>
    request.headers.get("origin") === "https://ghostbustersva.com",
  requireMember: async (_request: Request, options: { organizer?: boolean } = {}) => {
    const check = state.check as { ok: boolean; session: { isOrganizer: boolean } };
    if (options.organizer && check.ok && !check.session.isOrganizer) {
      return { ok: false, response: new Response("{}", { status: 403 }) };
    }
    return check;
  },
}));
vi.mock("../src/lib/rate-limit", () => ({ checkRateLimit: async () => ({ limited: false }) }));
vi.mock("../src/lib/member-calendar/server/google-photos", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/member-calendar/server/google-photos")>()),
  checkUploadEvent: async (id: string) => ({
    ok: true,
    event: { id, summary: "NoVA - Ecto Wash", start: { date: "2026-12-20" } },
  }),
  getPhotosUploadToken: async () => ({ accessToken: "at", expiresAt: 0 }),
  createAlbumPhotos: async () => {
    state.createCalls++;
    return state.created;
  },
}));

import { eq } from "drizzle-orm";
import { attendedCount, removeMark, reviewMarks } from "../src/lib/db/attendance";
import { recordPhotoUpload } from "../src/lib/db/logs";
import { eventAttendance, memberRsvps } from "../src/lib/db/schema";
import {
  attendableEvents,
  attendanceKey,
  checkAttendance,
  type AttendanceRsvp,
} from "../src/lib/member-calendar/attendance";
import { attendanceToCsv } from "../src/lib/member-calendar/server/attendance";
import { GET as getMine } from "../src/pages/api/attendance/mine";
import { DELETE as removeRoute, GET as getReview } from "../src/pages/api/attendance/review";
import { GET as getReviewCsv } from "../src/pages/api/attendance/review.csv";
import { POST as createPhotos } from "../src/pages/api/photos/create";
import { createTestDb, type TestDb } from "./helpers/test-db";

const ORIGIN = "https://ghostbustersva.com";
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-27T17:00:00Z");
const ago = (days: number) => new Date(NOW - days * DAY);

function rsvp(eventId: string, over: Partial<AttendanceRsvp> = {}): AttendanceRsvp {
  return {
    eventId,
    status: "yes",
    eventTitle: `Event ${eventId}`,
    eventStart: ago(5),
    dayGroupTitle: null,
    cancelled: false,
    ...over,
  };
}

/* --- The rules (R7.2, R7.3) ------------------------------------------------- */

describe("which events can be marked (R7.3)", () => {
  it("Yes or Maybe, started, in the last 90 days, not cancelled", () => {
    const rows = [
      rsvp("yes"),
      rsvp("maybe", { status: "maybe" }),
      rsvp("no", { status: "no" }),
      rsvp("removed", { status: "removed" }),
      rsvp("none", { status: "none" }),
      rsvp("future", { eventStart: new Date(NOW + DAY) }),
      rsvp("old", { eventStart: ago(91) }),
      rsvp("edge", { eventStart: ago(89.9) }),
      rsvp("cancelled", { cancelled: true }),
    ];
    const reason = (id: string) => {
      const r = checkAttendance(id, rows, [], NOW);
      return r.ok ? "ok" : r.reason;
    };
    expect(reason("yes")).toBe("ok");
    expect(reason("maybe")).toBe("ok");
    expect(reason("edge")).toBe("ok");
    expect(reason("no")).toBe("no_rsvp");
    expect(reason("removed")).toBe("no_rsvp");
    expect(reason("none")).toBe("no_rsvp");
    expect(reason("unknown")).toBe("no_rsvp");
    expect(reason("future")).toBe("not_started");
    expect(reason("old")).toBe("too_old");
    expect(reason("cancelled")).toBe("cancelled");
  });

  it("not once it's marked", () => {
    const rows = [rsvp("e1")];
    expect(checkAttendance("e1", rows, [{ eventId: "e1", attendanceKey: "e1" }], NOW)).toEqual({
      ok: false,
      reason: "marked",
    });
  });

  it("each occurrence of a series counts on its own", () => {
    const rows = [rsvp("s_20261213"), rsvp("s_20261220", { eventStart: ago(7) })];
    const marks = [{ eventId: "s_20261213", attendanceKey: "s_20261213" }];
    expect(checkAttendance("s_20261220", rows, marks, NOW)).toMatchObject({ ok: true });
  });
});

describe("a multi-day event counts once (R7.2)", () => {
  const sat = rsvp("sat", {
    eventStart: ago(8),
    dayGroupTitle: "totally rad",
    eventTitle: "Totally Rad (Saturday)",
  });
  const sun = rsvp("sun", {
    eventStart: ago(7),
    dayGroupTitle: "totally rad",
    eventTitle: "Totally Rad (Sunday)",
  });
  const nextYear = rsvp("later", { eventStart: ago(0.5), dayGroupTitle: "totally rad" });

  it("keys every day by the member's first day", () => {
    expect(attendanceKey(sun, [sat, sun])).toBe("sat");
    expect(attendanceKey(sat, [sat, sun])).toBe("sat");
    // More than 6 days after the last day: another event with the same name.
    expect(attendanceKey(nextYear, [sat, sun, nextYear])).toBe("later");
  });

  it("marking one day closes the others", () => {
    const marks = [{ eventId: "sun", attendanceKey: "sat" }];
    expect(checkAttendance("sat", [sat, sun], marks, NOW)).toMatchObject({ reason: "marked" });
  });

  it("lists it once, under its latest day, newest first", () => {
    const list = attendableEvents([sat, sun, rsvp("e1", { eventStart: ago(2) })], [], NOW);
    expect(list.map((e) => e.eventId)).toEqual(["e1", "sun"]);
  });
});

/* --- Storage ----------------------------------------------------------------- */

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("GOOGLE_PHOTOS_CLIENT_ID", "id");
  vi.stubEnv("GOOGLE_PHOTOS_CLIENT_SECRET", "secret");
  vi.stubEnv("GOOGLE_PHOTOS_REFRESH_TOKEN", "refresh");
  vi.stubEnv("GOOGLE_PHOTOS_ALBUM_ID", "album-1");
  state.check = {
    ok: true,
    session: { email: "egon@gmail.com", name: "Egon Spengler", isOrganizer: false },
    setCookie: null,
  };
  state.created = [
    { uploadToken: "u1", ok: true, mediaItemId: "m1", productUrl: "https://photos/m1" },
  ];
  state.createCalls = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await pg.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function recordRsvp(eventId: string, over: Partial<typeof memberRsvps.$inferInsert> = {}) {
  await pg.db.insert(memberRsvps).values({
    eventId,
    memberEmail: "egon@gmail.com",
    status: "yes",
    eventTitle: "Ecto Wash",
    eventStart: ago(7),
    eventEnd: ago(6.9),
    source: "site",
    ...over,
  });
}

const entry = (at: string, mediaItemId = "m1") => ({
  at,
  email: "Egon@Gmail.com",
  name: "Egon Spengler",
  note: "",
  failed: 0,
  photos: [{ fileName: "selfie.jpg", mediaItemId, productUrl: `https://photos/${mediaItemId}` }],
});

describe("the mark is written with its upload (R7.6)", () => {
  it("in the same statement, once per event", async () => {
    const attendance = { key: "e1", rsvpStatus: "yes" as const };
    expect(await recordPhotoUpload(pg.db, "e1", entry("2026-12-27T10:00:00Z"), attendance)).toEqual(
      { uploaded: true, marked: true },
    );
    expect(
      await recordPhotoUpload(pg.db, "e1", entry("2026-12-27T11:00:00Z", "m2"), attendance),
    ).toEqual({ uploaded: true, marked: false });
    expect(await attendedCount(pg.db, "egon@gmail.com")).toBe(1);
  });

  it("no mark without attendance", async () => {
    expect(await recordPhotoUpload(pg.db, "e1", entry("2026-12-27T10:00:00Z"))).toEqual({
      uploaded: true,
      marked: false,
    });
    expect(await pg.db.select().from(eventAttendance)).toHaveLength(0);
  });

  it("a removed mark frees the event to be marked again (R8.3)", async () => {
    const attendance = { key: "e1", rsvpStatus: "yes" as const };
    await recordPhotoUpload(pg.db, "e1", entry("2026-12-27T10:00:00Z"), attendance);
    const [mark] = await pg.db.select().from(eventAttendance);
    expect(await removeMark(pg.db, mark.id, "Ray@Gmail.com", "Wrong event")).toBe(true);
    expect(await removeMark(pg.db, mark.id, "ray@gmail.com", null)).toBe(false);
    expect(await attendedCount(pg.db, "egon@gmail.com")).toBe(0);
    expect(
      (await recordPhotoUpload(pg.db, "e1", entry("2026-12-27T12:00:00Z", "m3"), attendance))
        .marked,
    ).toBe(true);
    expect(await attendedCount(pg.db, "egon@gmail.com")).toBe(1);
  });
});

/* --- The routes -------------------------------------------------------------- */

const post = (body: unknown) =>
  createPhotos({
    request: new Request(`${ORIGIN}/api/photos/create`, {
      method: "POST",
      headers: { origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  } as Parameters<typeof createPhotos>[0]) as Promise<Response>;

const call = (route: unknown, request: Request) =>
  (route as (ctx: { request: Request }) => Promise<Response>)({ request });

const asOfficer = () => {
  state.check = {
    ok: true,
    session: { email: "ray@gmail.com", name: "Ray Stantz", isOrganizer: true },
    setCookie: null,
  };
};

describe("POST /api/photos/create with attendance (R7.6)", () => {
  const items = [{ uploadToken: "u1", fileName: "selfie.jpg" }];

  it("marks an eligible event", async () => {
    await recordRsvp("e1");
    const res = await post({ eventId: "e1", items, attendance: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ added: 1, attendance: "marked" });
    const [mark] = await pg.db.select().from(eventAttendance);
    expect(mark).toMatchObject({
      memberEmail: "egon@gmail.com",
      eventId: "e1",
      attendanceKey: "e1",
      rsvpStatus: "yes",
    });
    expect(mark.uploadId).not.toBeNull();
  });

  it("refuses an event without an RSVP before adding any photo", async () => {
    await recordRsvp("e1", { status: "no" });
    const res = await post({ eventId: "e1", items, attendance: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "attendance_not_eligible",
      reason: "no_rsvp",
    });
    expect(state.createCalls).toBe(0);
  });

  it("refuses a second mark", async () => {
    await recordRsvp("e1");
    await post({ eventId: "e1", items, attendance: true });
    state.created = [
      { uploadToken: "u1", ok: true, mediaItemId: "m2", productUrl: "https://photos/m2" },
    ];
    const res = await post({ eventId: "e1", items, attendance: true });
    expect(await res.json()).toMatchObject({ reason: "marked" });
  });

  it("records nothing when no photo was added", async () => {
    await recordRsvp("e1");
    state.created = [{ uploadToken: "u1", ok: false, message: "bad image" }];
    const res = await post({ eventId: "e1", items, attendance: true });
    expect(await res.json()).toMatchObject({ added: 0, attendance: "not_recorded" });
    expect(await pg.db.select().from(eventAttendance)).toHaveLength(0);
  });

  it("leaves a plain upload alone", async () => {
    await recordRsvp("e1", { status: "no" });
    const res = await post({ eventId: "e1", items });
    const body = await res.json();
    expect(body.added).toBe(1);
    expect(body.attendance).toBeUndefined();
  });
});

describe("GET /api/attendance/mine (R7.4, R7.8)", () => {
  it("lists what can be marked, and checks one event", async () => {
    await recordRsvp("e1");
    await recordRsvp("e2", { eventStart: ago(2), eventEnd: ago(1.9) });
    await post({
      eventId: "e1",
      items: [{ uploadToken: "u1", fileName: "a.jpg" }],
      attendance: true,
    });

    const res = await call(getMine, new Request(`${ORIGIN}/api/attendance/mine?event=e1`));
    expect(await res.json()).toEqual({
      ok: true,
      attended: 1,
      eligible: [
        { eventId: "e2", title: "Ecto Wash", start: ago(2).toISOString(), rsvpStatus: "yes" },
      ],
      event: { eligible: false, reason: "marked" },
    });
  });
});

describe("the officers' review (R8)", () => {
  beforeEach(async () => {
    await recordRsvp("e1");
    await post({
      eventId: "e1",
      items: [{ uploadToken: "u1", fileName: "selfie.jpg" }],
      attendance: true,
    });
  });

  it("lists marks with their photos, and flags a lost RSVP (R8.1, R8.2)", async () => {
    let [mark] = await reviewMarks(pg.db, NOW);
    expect(mark).toMatchObject({
      memberEmail: "egon@gmail.com",
      memberName: "Egon Spengler",
      eventTitle: "Ecto Wash",
      rsvpStatus: "yes",
      currentStatus: "yes",
      flagged: false,
      photos: [{ fileName: "selfie.jpg", productUrl: "https://photos/m1" }],
      removedAt: null,
    });
    await pg.db.update(memberRsvps).set({ status: "no" }).where(eq(memberRsvps.eventId, "e1"));
    [mark] = await reviewMarks(pg.db, NOW);
    expect(mark).toMatchObject({ currentStatus: "no", flagged: true });
    // The mark stays (R7.7).
    expect(await attendedCount(pg.db, "egon@gmail.com")).toBe(1);
  });

  it("is for officers only", async () => {
    expect((await call(getReview, new Request(`${ORIGIN}/api/attendance/review`))).status).toBe(
      403,
    );
    expect((await call(getReviewCsv, new Request(`${ORIGIN}/x`))).status).toBe(403);
    const del = new Request(`${ORIGIN}/api/attendance/review`, {
      method: "DELETE",
      headers: { origin: ORIGIN },
      body: JSON.stringify({ id: 1 }),
    });
    expect((await call(removeRoute, del)).status).toBe(403);
  });

  it("an officer removes a mark with a reason (R8.3)", async () => {
    asOfficer();
    const [{ id }] = (await (await call(getReview, new Request(`${ORIGIN}/x`))).json()).marks;
    const remove = (body: unknown) =>
      call(
        removeRoute,
        new Request(`${ORIGIN}/api/attendance/review`, {
          method: "DELETE",
          headers: { origin: ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    expect((await remove({ id: "1" })).status).toBe(400);
    expect((await remove({ id, reason: "  Not   this event " })).status).toBe(200);
    expect((await remove({ id })).status).toBe(404);
    const [mark] = await reviewMarks(pg.db, NOW);
    expect(mark).toMatchObject({ removedBy: "ray@gmail.com", removedReason: "Not this event" });
    expect(await attendedCount(pg.db, "egon@gmail.com")).toBe(0);
  });

  it("exports CSV (R8.4)", async () => {
    asOfficer();
    const res = await call(getReviewCsv, new Request(`${ORIGIN}/x`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("gbva-attendance-2026-12-27.csv");
    const lines = (await res.text()).trim().split("\r\n");
    expect(lines[0]).toBe(
      "Marked,Member,Email,Event,Event start,RSVP when marked,RSVP now,Flagged,Photos,Removed,Removed by,Reason",
    );
    expect(lines[1]).toContain('"Ecto Wash"');
    expect(lines[1]).toContain('"https://photos/m1"');
    expect(attendanceToCsv([]).trim()).toBe(lines[0]);
  });
});
