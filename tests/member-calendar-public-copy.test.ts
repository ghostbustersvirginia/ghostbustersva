/** PRD 023, phase 3: the public copy sync, colour, images and log (R5–R8). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PRIVATE = "private@group.calendar.google.com";
const PUBLIC = "public@group.calendar.google.com";
const env = vi.hoisted(() => ({ publicCal: "public@group.calendar.google.com" as string | null }));

vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: {
    calendarId: () => "private@group.calendar.google.com",
    publicEventsCalendarId: () => env.publicCal,
    publicBlobStoreId: () => "store",
  },
}));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  withLock: (_key: string, fn: () => Promise<unknown>) => fn(),
}));
const images = vi.hoisted(() => ({
  publish: vi.fn(
    async (copyId: string, fileId: string) => `https://blob.test/${copyId}-${fileId}.webp`,
  ),
  remove: vi.fn(async () => {}),
}));
vi.mock("../src/lib/member-calendar/server/public-images", () => ({
  publishImage: images.publish,
  deletePublicImage: images.remove,
}));

/* A small in-memory Google Calendar: two calendars, by ID. */
type Event = import("../src/lib/member-calendar/server/google-api").GoogleEvent;
const calendars = vi.hoisted(() => new Map<string, Map<string, Event>>());
const writes = vi.hoisted(() => ({ count: 0 }));
/** Events outside the window: readable by ID, but not listed. */
const outside = vi.hoisted(() => new Set<string>());

vi.mock("../src/lib/member-calendar/server/google-api", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../src/lib/member-calendar/server/google-api")>();
  const cal = (id: string) => {
    if (!calendars.has(id)) calendars.set(id, new Map());
    return calendars.get(id)!;
  };
  let version = 1;
  const stamp = (event: Event): Event => ({
    ...event,
    etag: `"${version++}"`,
    updated: new Date(Date.UTC(2027, 0, 1, 0, 0, version)).toISOString(),
  });
  /** An occurrence of a copied series as Google would make it, from its private twin. */
  const occurrence = (calendarId: string, id: string): Event | null => {
    const [seriesId, suffix] = id.split("_");
    const series = cal(calendarId).get(seriesId);
    const sourceId = series?.extendedProperties?.private?.gbvaSourceEventId;
    const twin = sourceId ? cal(PRIVATE_ID).get(`${sourceId}_${suffix}`) : undefined;
    if (!series || !twin) return null;
    return {
      id,
      recurringEventId: seriesId,
      status: "confirmed",
      summary: series.summary,
      description: series.description,
      location: series.location,
      start: twin.originalStartTime,
      end: { dateTime: shift(twin.originalStartTime!.dateTime!, durationOf(series)) },
      originalStartTime: twin.originalStartTime,
    };
  };
  const PRIVATE_ID = "private@group.calendar.google.com";
  const shift = (at: string, ms: number) => new Date(Date.parse(at) + ms).toISOString();
  const durationOf = (e: Event) =>
    Date.parse(e.end?.dateTime ?? "") - Date.parse(e.start?.dateTime ?? "");
  const merge = (event: Event, body: Record<string, unknown>): Event => {
    const next = { ...event } as Record<string, unknown>;
    for (const [key, value] of Object.entries(body)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    return next as unknown as Event;
  };
  return {
    ...real,
    listAllEvents: async (calendarId: string) =>
      [...cal(calendarId).values()].filter((e) => !outside.has(e.id)),
    getCalendarEvent: async (
      calendarId: string,
      id: string,
      options: { includeCancelled?: boolean } = {},
    ) => {
      const event = cal(calendarId).get(id) ?? null;
      if (event?.status === "cancelled" && !options.includeCancelled) return null;
      return event;
    },
    listEventInstances: async (calendarId: string, seriesId: string) => {
      const series = cal(calendarId).get(seriesId);
      const sourceId = series?.extendedProperties?.private?.gbvaSourceEventId;
      if (!sourceId) return [];
      return [...cal(PRIVATE_ID).values()]
        .filter((e) => e.recurringEventId === sourceId)
        .map((e) => {
          const id = `${seriesId}_${e.id.split("_")[1]}`;
          return cal(calendarId).get(id) ?? occurrence(calendarId, id)!;
        });
    },
    insertEvent: async (calendarId: string, body: Record<string, unknown>) => {
      const id = body.id as string;
      if (cal(calendarId).has(id)) throw new real.GoogleApiError(409, "duplicate");
      writes.count++;
      const event = stamp({ status: "confirmed", ...(body as unknown as Event) });
      cal(calendarId).set(id, event);
      return event;
    },
    putEvent: async (calendarId: string, id: string, body: Record<string, unknown>) => {
      writes.count++;
      const event = stamp({ ...(body as unknown as Event), id });
      cal(calendarId).set(id, event);
      return event;
    },
    patchEvent: async (
      calendarId: string,
      id: string,
      _etag: string | null,
      body: Record<string, unknown>,
    ) => {
      writes.count++;
      const current = cal(calendarId).get(id) ?? occurrence(calendarId, id);
      if (!current) throw new real.GoogleApiError(404, "not found");
      const event = stamp(merge(current, body));
      cal(calendarId).set(id, event);
      return event;
    },
    deleteEvent: async (calendarId: string, id: string) => {
      writes.count++;
      const current = cal(calendarId).get(id) ?? occurrence(calendarId, id);
      if (current) cal(calendarId).set(id, stamp({ ...current, status: "cancelled" }));
    },
  };
});

import { publicEventChanges } from "../src/lib/db/schema";
import { buildEventPatch, buildInsertBody } from "../src/lib/member-calendar/server/event-edit";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";
import {
  applyPublicTimes,
  copyBody,
  copyDiff,
  copyIdFor,
  copyInstanceId,
  copyTitle,
  dayGroupWinner,
  desiredCopy,
} from "../src/lib/member-calendar/server/public-copy";
import { syncPublicEvents } from "../src/lib/member-calendar/server/public-copy-service";
import { createTestDb, type TestDb } from "./helpers/test-db";

const block = (privateHtml: string, publicHtml: string, times = "") =>
  `${privateHtml}<br><br>#public${times ? `<br>Public times: ${times}` : ""}<br><br>----------<br><br>${publicHtml}`;

function event(overrides: Partial<GoogleEvent> = {}): GoogleEvent {
  return {
    id: "e1",
    etag: '"e1"',
    status: "confirmed",
    summary: "RVA - Picnic",
    description: block("Meet at 8.", "Come say hi!"),
    location: "Byrd Park, Richmond, VA",
    start: { dateTime: "2027-01-03T08:00:00-05:00", timeZone: "America/New_York" },
    end: { dateTime: "2027-01-03T16:00:00-05:00", timeZone: "America/New_York" },
    organizer: { email: PRIVATE },
    updated: "2027-01-01T00:00:00Z",
    ...overrides,
  };
}

const priv = () => calendars.get(PRIVATE)!;
const pub = () => calendars.get(PUBLIC)!;
const put = (...events: GoogleEvent[]) => events.forEach((e) => priv().set(e.id, e));
const sync = (options: Partial<Parameters<typeof syncPublicEvents>[0]> = {}) =>
  syncPublicEvents({ source: "sync", ...options });

let testDb: TestDb;
const rows = async () =>
  (await testDb.db.select().from(publicEventChanges).orderBy(publicEventChanges.id)).map((r) => ({
    action: r.action,
    source: r.source,
    editor: r.editorEmail,
    eventId: r.eventId,
    title: r.title,
    fields: r.fields,
  }));

beforeEach(async () => {
  calendars.clear();
  calendars.set(PRIVATE, new Map());
  calendars.set(PUBLIC, new Map());
  writes.count = 0;
  outside.clear();
  env.publicCal = PUBLIC;
  images.publish.mockClear();
  images.remove.mockClear();
  testDb = await createTestDb();
});

afterEach(async () => {
  await testDb.close();
  vi.restoreAllMocks();
});

describe("the copy's fields (R5.2, R5.3)", () => {
  it("makes a stable Google event ID from the private ID", () => {
    const id = copyIdFor("abc_20270103T130000Z");
    expect(id).toMatch(/^[a-v0-9]{40}$/);
    expect(copyIdFor("abc_20270103T130000Z")).toBe(id);
    expect(copyIdFor("abd")).not.toBe(id);
  });

  it("names a copied series' occurrences after the private ones", () => {
    expect(copyInstanceId("copy", "series_20270103T130000Z")).toBe("copy_20270103T130000Z");
    expect(copyInstanceId("copy", "oneoff")).toBeNull();
  });

  it("drops the chapter prefix and keeps the day suffix", () => {
    expect(copyTitle("RVA - Con (Saturday)")).toBe("Con (Saturday)");
    expect(copyTitle("Picnic")).toBe("Picnic");
  });

  it("copies the title, time, place, public description and image only", () => {
    const copy = desiredCopy(
      event({
        attachments: [{ fileId: "f1", mimeType: "image/jpeg", fileUrl: "https://drive" }],
        attendees: [{ email: "someone@example.com" }],
      }),
    );
    expect(copy).toMatchObject({
      summary: "Picnic",
      description: "Come say hi!",
      location: "Byrd Park, Richmond, VA",
      start: { dateTime: "2027-01-03T08:00:00-05:00" },
      recurrence: null,
      imageFileId: "f1",
      timesProblem: null,
    });
    const body = copyBody(copy, "https://blob.test/x.webp");
    expect(body).not.toHaveProperty("attendees");
    expect(body).toMatchObject({
      guestsCanSeeOtherGuests: false,
      attachments: [{ fileUrl: "https://blob.test/x.webp", mimeType: "image/webp" }],
      extendedProperties: {
        private: { gbvaSourceEventId: "e1", gbvaImageFileId: "f1" },
        shared: { gbvaImageUrl: "https://blob.test/x.webp" },
      },
    });
  });

  it("uses public times of 10–2 on an 8–4 event (R4.9)", () => {
    const copy = desiredCopy(event({ description: block("", "Hi", "10:00 AM - 2:00 PM") }));
    expect(copy.start).toEqual({ dateTime: "2027-01-03T10:00:00", timeZone: "America/New_York" });
    expect(copy.end).toEqual({ dateTime: "2027-01-03T14:00:00", timeZone: "America/New_York" });
  });

  it("ignores hand-typed public times outside the event's, and says why (R5.13)", () => {
    const copy = desiredCopy(event({ description: block("", "Hi", "6:00 PM - 9:00 PM") }));
    expect(copy.start.dateTime).toBe("2027-01-03T08:00:00-05:00");
    expect(copy.timesProblem).toBe("public times outside the event's times");
    expect(desiredCopy(event({ description: block("", "Hi", "whenever") })).timesProblem).toMatch(
      /unreadable/,
    );
  });

  it("reads public times past midnight on an overnight event", () => {
    const applied = applyPublicTimes(
      { dateTime: "2027-01-03T20:00:00-05:00" },
      { dateTime: "2027-01-04T02:00:00-05:00" },
      { start: "22:00", end: "01:00" },
    );
    if ("problem" in applied) throw new Error(applied.problem);
    expect(applied.start.toString()).toBe("2027-01-03T22:00:00");
    expect(applied.end.toString()).toBe("2027-01-04T01:00:00");
  });

  it("finds no difference between a copy and what Google sends back for it", () => {
    const desired = desiredCopy(event({ description: block("", "Hi", "10am - 2pm") }));
    const returned: GoogleEvent = {
      ...(copyBody(desired, null) as unknown as GoogleEvent),
      start: { dateTime: "2027-01-03T10:00:00-05:00", timeZone: "America/New_York" },
      end: { dateTime: "2027-01-03T14:00:00-05:00", timeZone: "America/New_York" },
    };
    expect(copyDiff(desired, returned)).toEqual([]);
    expect(copyDiff(desired, { ...returned, summary: "Changed" })).toEqual(["title"]);
  });

  it("picks the most recently updated day when a group's days disagree (R5.11)", () => {
    const sat = event({ id: "a", summary: "Con (Saturday)", updated: "2027-01-01T00:00:00Z" });
    const sun = event({
      id: "b",
      summary: "Con (Sunday)",
      description: "Private only",
      updated: "2027-01-02T00:00:00Z",
    });
    expect(dayGroupWinner([sat, sun])?.id).toBe("b");
    expect(dayGroupWinner([sat, { ...sun, description: sat.description }])).toBeNull();
  });
});

describe("the public colour in the site's saves (R6.4)", () => {
  it("sets Sage when a save marks an event, and clears it when one unmarks it", () => {
    const plain = event({ description: "Meet at 8." });
    expect(
      buildEventPatch({ description: { from: "", to: block("Meet.", "Hi") } }, plain).colorId,
    ).toBe("2");
    const marked = event({ colorId: "2" });
    const body = buildEventPatch({ description: { from: "", to: "Meet." } }, marked);
    expect(body).toHaveProperty("colorId", null);
    expect(body).not.toHaveProperty("attendees");
  });

  it("leaves a colour someone chose alone", () => {
    const chosen = event({ description: "Meet at 8.", colorId: "5" });
    const body = buildEventPatch({ description: { from: "", to: "Meet at 9." } }, chosen);
    expect(body).not.toHaveProperty("colorId");
  });

  it("clears Sage when Interest is checked on a public event (R4.10)", () => {
    const body = buildEventPatch(
      { title: { from: "RVA - Picnic", to: "Interest - RVA - Picnic" } },
      event({ colorId: "2" }),
    );
    expect(body.colorId).toBeNull();
  });

  it("creates a public event in Sage", () => {
    const request = {
      eventId: "0123456789abcdef0123456789abcdef",
      title: "Picnic",
      when: { allDay: false as const, start: "2027-01-03T08:00", end: "2027-01-03T16:00" },
      location: "",
      image: false,
    };
    expect(buildInsertBody({ ...request, description: block("", "Hi") }).colorId).toBe("2");
    expect(buildInsertBody({ ...request, description: "Hi" })).not.toHaveProperty("colorId");
  });
});

describe("the copy sync (R5)", () => {
  it("publishes a marked event, colours it Sage and logs it", async () => {
    put(event());
    const result = await sync();
    const copy = pub().get(copyIdFor("e1"))!;
    expect(copy).toMatchObject({
      summary: "Picnic",
      description: "Come say hi!",
      location: "Byrd Park, Richmond, VA",
      extendedProperties: { private: { gbvaSourceEventId: "e1" } },
    });
    expect(priv().get("e1")?.colorId).toBe("2");
    expect(result).toMatchObject({ copying: true, failed: 0 });
    expect(await rows()).toEqual([
      expect.objectContaining({
        action: "published",
        source: "sync",
        editor: null,
        title: "Picnic",
      }),
    ]);
  });

  it("changes nothing on a second pass (R5.7, R8.2)", async () => {
    put(event());
    await sync();
    writes.count = 0;
    const result = await sync();
    expect(result.writes).toBe(0);
    expect(writes.count).toBe(0);
    expect(await rows()).toHaveLength(1);
  });

  it("updates the copy for a title change, but not for the private description", async () => {
    put(event());
    await sync();
    put(event({ description: block("Meet at 7 instead.", "Come say hi!"), colorId: "2" }));
    expect((await sync()).writes).toBe(0);
    put(event({ summary: "RVA - Big Picnic", colorId: "2" }));
    await sync();
    expect(pub().get(copyIdFor("e1"))?.summary).toBe("Big Picnic");
    expect((await rows()).at(-1)).toMatchObject({ action: "updated", fields: ["title"] });
  });

  it("overwrites edits made on the public calendar (R5.7)", async () => {
    put(event());
    await sync();
    const id = copyIdFor("e1");
    pub().set(id, { ...pub().get(id)!, location: "Somewhere else" });
    await sync();
    expect(pub().get(id)?.location).toBe("Byrd Park, Richmond, VA");
  });

  it("deletes the copy and clears Sage when the event is unmarked (R5.5, R6.3)", async () => {
    put(event({ attachments: [{ fileId: "f1", mimeType: "image/png" }] }));
    await sync();
    put({ ...priv().get("e1")!, description: "Meet at 8." });
    await sync();
    expect(pub().get(copyIdFor("e1"))?.status).toBe("cancelled");
    expect(priv().get("e1")?.colorId).toBeUndefined();
    expect(images.remove).toHaveBeenCalledWith(`https://blob.test/${copyIdFor("e1")}-f1.webp`);
    expect((await rows()).at(-1)).toMatchObject({ action: "unpublished" });

    // A colour chosen afterwards stays.
    put({ ...priv().get("e1")!, colorId: "2" });
    writes.count = 0;
    await sync();
    expect(priv().get("e1")?.colorId).toBe("2");
    expect(writes.count).toBe(0);
  });

  it("brings a deleted copy back when the event is marked again (R5.2)", async () => {
    put(event());
    await sync();
    put({ ...priv().get("e1")!, description: "Meet at 8." });
    await sync();
    put(event());
    await sync();
    expect(pub().get(copyIdFor("e1"))?.status).toBe("confirmed");
    expect((await rows()).map((r) => r.action)).toEqual(["published", "unpublished", "published"]);
  });

  it("labels a cancelled event's copy, and restores it (R5.5)", async () => {
    put(event());
    await sync();
    put({ ...priv().get("e1")!, status: "cancelled" });
    await sync();
    expect(pub().get(copyIdFor("e1"))?.summary).toBe("Cancelled - Picnic");
    put({ ...priv().get("e1")!, status: "confirmed" });
    await sync();
    expect(pub().get(copyIdFor("e1"))?.summary).toBe("Picnic");
    expect((await rows()).map((r) => r.action)).toEqual(["published", "cancelled", "restored"]);
  });

  it("never copies or colours an Interest event, and removes an old copy (R5.12)", async () => {
    put(event());
    await sync();
    put({ ...priv().get("e1")!, summary: "Interest - RVA - Picnic" });
    await sync();
    expect(pub().get(copyIdFor("e1"))?.status).toBe("cancelled");
    expect(priv().get("e1")?.colorId).toBeUndefined();
    expect(priv().get("e1")?.description).toContain("#public");

    put(event({ id: "e2", summary: "Interest - Picnic" }));
    await sync();
    expect(pub().has(copyIdFor("e2"))).toBe(false);
    expect(priv().get("e2")?.colorId).toBeUndefined();
  });

  it("copies the image once, and replaces it when it changes (R7)", async () => {
    put(event({ attachments: [{ fileId: "f1", mimeType: "image/png" }] }));
    await sync();
    await sync();
    expect(images.publish).toHaveBeenCalledTimes(1);
    put({ ...priv().get("e1")!, attachments: [{ fileId: "f2", mimeType: "image/png" }] });
    await sync();
    const copy = pub().get(copyIdFor("e1"))!;
    expect(copy.extendedProperties?.shared?.gbvaImageUrl).toBe(
      `https://blob.test/${copyIdFor("e1")}-f2.webp`,
    );
    expect(images.remove).toHaveBeenCalledWith(`https://blob.test/${copyIdFor("e1")}-f1.webp`);
    expect((await rows()).at(-1)).toMatchObject({ action: "updated", fields: ["image"] });
  });

  it("doesn't count an image that still can't be copied as a change (R7.5)", async () => {
    images.publish.mockResolvedValue(null as unknown as string);
    put(event({ attachments: [{ fileId: "f1", mimeType: "image/png" }] }));
    await sync();
    writes.count = 0;
    await sync();
    expect(writes.count).toBe(0);
    images.publish.mockImplementation(
      async (c: string, f: string) => `https://blob.test/${c}-${f}.webp`,
    );
  });

  it("settles a multi-day group's days on the latest one (R5.11)", async () => {
    put(
      event({ id: "a", summary: "Con (Saturday)", updated: "2027-01-02T00:00:00Z" }),
      event({
        id: "b",
        summary: "Con (Sunday)",
        description: "Sunday setup.",
        start: { dateTime: "2027-01-04T08:00:00-05:00" },
        end: { dateTime: "2027-01-04T16:00:00-05:00" },
        updated: "2027-01-01T00:00:00Z",
      }),
    );
    await sync();
    expect(priv().get("b")?.description).toContain("Sunday setup.");
    expect(priv().get("b")?.description).toContain("Come say hi!");
    expect(pub().get(copyIdFor("b"))?.summary).toBe("Con (Sunday)");
    expect(pub().get(copyIdFor("a"))?.summary).toBe("Con (Saturday)");
  });

  it("copies a public series once, with moved and unmarked occurrences (R5.6)", async () => {
    const master = event({
      id: "s",
      summary: "Weekly Workshop",
      recurrence: ["RRULE:FREQ=WEEKLY"],
      start: { dateTime: "2027-01-04T20:00:00-05:00", timeZone: "America/New_York" },
      end: { dateTime: "2027-01-04T22:00:00-05:00", timeZone: "America/New_York" },
    });
    const occurrence = (suffix: string, at: string, overrides: Partial<GoogleEvent> = {}) =>
      event({
        id: `s_${suffix}`,
        recurringEventId: "s",
        summary: "Weekly Workshop",
        originalStartTime: { dateTime: at },
        start: { dateTime: at },
        end: { dateTime: new Date(Date.parse(at) + 2 * 3600_000).toISOString() },
        ...overrides,
      });
    priv().set("s", master);
    put(
      occurrence("20270105T010000Z", "2027-01-05T01:00:00.000Z"),
      occurrence("20270112T010000Z", "2027-01-12T01:00:00.000Z", {
        start: { dateTime: "2027-01-12T02:00:00.000Z" },
        end: { dateTime: "2027-01-12T04:00:00.000Z" },
      }),
      occurrence("20270119T010000Z", "2027-01-19T01:00:00.000Z", { description: "Members only." }),
    );
    await sync();
    const copyId = copyIdFor("s");
    expect(pub().get(copyId)).toMatchObject({
      summary: "Weekly Workshop",
      recurrence: ["RRULE:FREQ=WEEKLY"],
    });
    expect(pub().get(`${copyId}_20270112T010000Z`)?.start?.dateTime).toBe(
      "2027-01-12T02:00:00.000Z",
    );
    expect(pub().get(`${copyId}_20270119T010000Z`)?.status).toBe("cancelled");
    expect(pub().has(`${copyId}_20270105T010000Z`)).toBe(false);
    expect(priv().get("s")?.colorId).toBe("2");
    const logged = await rows();
    expect(logged[0]).toMatchObject({ action: "published", eventId: "s" });
    expect(logged.slice(1).every((r) => r.action === "updated")).toBe(true);
    expect(logged.slice(1).map((r) => r.fields.at(-1))).toEqual([
      "2027-01-12T01:00:00.000Z",
      "2027-01-19T01:00:00.000Z",
    ]);
  });

  it("reconciles copies whose event is outside the window (R5.4, R5.10)", async () => {
    put(event({ id: "old" }), event({ id: "gone" }), event({ id: "past" }));
    await sync();
    for (const id of ["old", "gone", "past"]) outside.add(id);
    put({ ...priv().get("old")!, description: "Meet at 8." });
    put({ ...priv().get("gone")!, status: "cancelled" });

    await sync();
    expect(pub().get(copyIdFor("old"))?.status).toBe("confirmed");

    await sync({ reconcile: true });
    expect(pub().get(copyIdFor("old"))?.status).toBe("cancelled");
    expect(pub().get(copyIdFor("gone"))?.summary).toBe("Cancelled - Picnic");
    expect(pub().get(copyIdFor("past"))).toMatchObject({ status: "confirmed", summary: "Picnic" });
  });

  it("plans without writing or logging in a dry run (R5.8)", async () => {
    put(event());
    const result = await sync({ source: "backfill", dryRun: true });
    expect(result.writes).toBe(2);
    expect(result.lines).toEqual([`colour e1`, `publish ${copyIdFor("e1")} (Picnic)`]);
    expect(writes.count).toBe(0);
    expect(await rows()).toEqual([]);
  });

  it("only colours events when there's no public calendar (R1.3)", async () => {
    env.publicCal = null;
    put(event());
    const result = await sync();
    expect(result.copying).toBe(false);
    expect(priv().get("e1")?.colorId).toBe("2");
    expect(pub().size).toBe(0);
  });

  it("logs a site save with its editor, and touches only that save's events", async () => {
    put(event(), event({ id: "e2", summary: "Other" }));
    await sync({ source: "site", editor: " Officer@GBVA.com", eventIds: ["e1"] });
    expect(pub().has(copyIdFor("e2"))).toBe(false);
    expect(await rows()).toEqual([
      expect.objectContaining({ action: "published", source: "site", editor: "officer@gbva.com" }),
    ]);
  });

  it("still writes copies when the log can't be written (R8.5)", async () => {
    const { setDbForTests } = await import("../src/lib/db/client");
    setDbForTests(null);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    put(event());
    await sync();
    expect(pub().get(copyIdFor("e1"))?.summary).toBe("Picnic");
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("not logged"));
  });

  it("logs a failed write and carries on (R5.9)", async () => {
    put(event(), event({ id: "e2" }));
    const google = await import("../src/lib/member-calendar/server/google-api");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(google, "insertEvent").mockRejectedValueOnce(new Error("boom"));
    const result = await sync();
    expect(result.failed).toBe(1);
    expect(pub().has(copyIdFor("e2"))).toBe(true);
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining(copyIdFor("e1")),
      expect.any(Error),
    );
  });
});
