import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDbForTests } from "../src/lib/db/client";
import {
  appendEventEdit,
  appendLateChanges,
  appendPhotoUpload,
  insertEventEdits,
  insertLateChanges,
  insertPhotoUpload,
  readLateChanges,
  readPhotoUploadTotal,
  readPhotoUploads,
} from "../src/lib/db/logs";
import { eventEdits } from "../src/lib/db/schema";
import type { PhotoUploadLogEntry } from "../src/lib/member-calendar/photos";
import type { EventEditAuditEntry } from "../src/lib/member-calendar/server/event-edit";
import type { LateChangeRecord } from "../src/lib/member-calendar/server/records";
import { createTestDb, type TestDb } from "./helpers/test-db";

let testDb: TestDb;

beforeEach(async () => {
  testDb = await createTestDb();
});

afterEach(async () => {
  await testDb.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const edit = (overrides: Partial<EventEditAuditEntry> = {}): EventEditAuditEntry => ({
  at: "2026-12-20T15:00:00.000Z",
  action: "edit",
  editor: "Officer@GBVA.com ",
  eventId: "e1",
  scope: "single",
  fields: ["title", "location"],
  notified: true,
  ...overrides,
});

const late = (overrides: Partial<LateChangeRecord> = {}): LateChangeRecord => ({
  eventId: "e1",
  eventTitle: "Holiday Parade",
  rawTitle: "[RVA] Holiday Parade",
  chapter: "RVA",
  eventStart: "2026-12-20T14:00:00-05:00",
  memberEmail: "pat@gmail.com",
  memberName: "Pat Member",
  previousStatus: "accepted",
  newStatus: "declined",
  changedAt: "2026-12-20T18:30:00.000Z",
  minutesBeforeStart: 30,
  source: "site",
  ...overrides,
});

const upload = (overrides: Partial<PhotoUploadLogEntry> = {}): PhotoUploadLogEntry => ({
  at: "2026-12-21T01:00:00.000Z",
  email: "Pat@Gmail.com",
  name: "Pat Member",
  note: "Great turnout",
  failed: 1,
  photos: [
    { fileName: "a.jpg", mediaItemId: "m-a", productUrl: "https://photos/a", caption: "Ecto-1" },
    { fileName: "b.jpg", mediaItemId: "m-b", productUrl: "https://photos/b" },
  ],
  ...overrides,
});

describe("event edits (R3.1)", () => {
  it("stores each entry with the editor normalized, and ignores repeats", async () => {
    await appendEventEdit(edit());
    await appendEventEdit(edit({ action: "create", at: "2026-12-20T16:00:00.000Z" }));
    expect(await insertEventEdits(testDb.db, [edit()])).toBe(0);

    const rows = await testDb.db.select().from(eventEdits).orderBy(eventEdits.at);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      action: "edit",
      editorEmail: "officer@gbva.com",
      eventId: "e1",
      scope: "single",
      fields: ["title", "location"],
      notified: true,
    });
    expect(rows[1]?.action).toBe("create");
  });
});

describe("late RSVP changes (R3.2)", () => {
  it("reads back exactly what was written, oldest first, within the range", async () => {
    const early = late({ changedAt: "2026-01-05T12:00:00.000Z", newStatus: "tentative" });
    const later = late();
    const outside = late({ changedAt: "2027-02-01T00:00:00.000Z" });
    await appendLateChanges([later, outside, early]);

    const read = await readLateChanges(
      new Date("2026-01-01T00:00:00Z"),
      new Date("2026-12-31T23:59:59Z"),
    );
    expect(read).toEqual([early, later]);
  });

  it("includes both ends of the range and skips repeats (R3.5)", async () => {
    await appendLateChanges([late()]);
    expect(await insertLateChanges(testDb.db, [late()])).toBe(0);
    const instant = new Date(late().changedAt);
    expect(await readLateChanges(instant, instant)).toHaveLength(1);
  });

  it("keeps a null chapter and negative minutes (a change after the start)", async () => {
    const record = late({ chapter: null, minutesBeforeStart: -15, source: "google" });
    await appendLateChanges([record]);
    expect(await readLateChanges(new Date(0), new Date("2030-01-01"))).toEqual([record]);
  });
});

describe("photo uploads (R3.3)", () => {
  it("stores a batch with its photos in order and returns the event total", async () => {
    expect(await appendPhotoUpload("e1", upload())).toBe(2);
    const third = upload({
      at: "2026-12-21T02:00:00.000Z",
      photos: [{ fileName: "c.jpg", mediaItemId: "m-c", productUrl: "https://photos/c" }],
    });
    expect(await appendPhotoUpload("e1", third)).toBe(3);
    expect(await appendPhotoUpload("e2", upload({ photos: [] }))).toBe(0);
    expect(await readPhotoUploadTotal("e1")).toBe(3);

    const { entries, nextBefore } = await readPhotoUploads("e1");
    expect(nextBefore).toBeNull();
    expect(entries.map((e) => e.at)).toEqual([third.at, upload().at]);
    expect(entries[1]).toEqual({ ...upload(), id: entries[1]?.id, email: "pat@gmail.com" });
  });

  it("ignores a repeated batch, so the backfill can run twice (R6.3)", async () => {
    expect(await insertPhotoUpload(testDb.db, "e1", upload())).toBe(true);
    expect(await insertPhotoUpload(testDb.db, "e1", upload())).toBe(false);
    expect(await readPhotoUploadTotal("e1")).toBe(2);
  });

  it("pages entries newest first with a before cursor", async () => {
    for (let n = 0; n < 5; n++) {
      await appendPhotoUpload(
        "e1",
        upload({
          at: `2026-12-21T0${n}:00:00.000Z`,
          photos: [{ fileName: `${n}.jpg`, mediaItemId: `m${n}`, productUrl: `https://p/${n}` }],
        }),
      );
    }
    const first = await readPhotoUploads("e1", { limit: 2 });
    expect(first.entries.map((e) => e.photos[0]?.fileName)).toEqual(["4.jpg", "3.jpg"]);
    expect(first.nextBefore).toBe(first.entries[1]?.id);

    const second = await readPhotoUploads("e1", { limit: 2, before: first.nextBefore! });
    expect(second.entries.map((e) => e.photos[0]?.fileName)).toEqual(["2.jpg", "1.jpg"]);

    const last = await readPhotoUploads("e1", { limit: 2, before: second.nextBefore! });
    expect(last.entries.map((e) => e.photos[0]?.fileName)).toEqual(["0.jpg"]);
    expect(last.nextBefore).toBeNull();
  });

  it("orders by upload time, not id, when older batches arrive later (backfill)", async () => {
    // Inserted newest first, as a backfill after the switch would be.
    for (const n of [3, 1, 2, 0]) {
      await appendPhotoUpload(
        "e1",
        upload({
          at: `2026-12-21T0${n}:00:00.000Z`,
          photos: [{ fileName: `${n}.jpg`, mediaItemId: `m${n}`, productUrl: `https://p/${n}` }],
        }),
      );
    }
    const first = await readPhotoUploads("e1", { limit: 3 });
    expect(first.entries.map((e) => e.photos[0]?.fileName)).toEqual(["3.jpg", "2.jpg", "1.jpg"]);
    const rest = await readPhotoUploads("e1", { limit: 3, before: first.nextBefore! });
    expect(rest.entries.map((e) => e.photos[0]?.fileName)).toEqual(["0.jpg"]);
  });
});

describe("without a database (same as Redis today)", () => {
  beforeEach(() => {
    setDbForTests(null);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("logs and returns empty results instead of throwing", async () => {
    await expect(appendEventEdit(edit())).resolves.toBeUndefined();
    await expect(appendLateChanges([late()])).resolves.toBeUndefined();
    expect(await appendPhotoUpload("e1", upload())).toBeNull();
    expect(await readPhotoUploadTotal("e1")).toBe(0);
    expect(await readPhotoUploads("e1")).toEqual({ entries: [], nextBefore: null });
    expect(await readLateChanges(new Date(0), new Date())).toEqual([]);
    expect(console.error).toHaveBeenCalledTimes(3);
  });

  it("logs a failed query and carries on", async () => {
    await testDb.close();
    testDb = await createTestDb();
    const broken = testDb.db;
    setDbForTests({
      ...broken,
      select: () => {
        throw new Error("connection reset");
      },
      execute: () => Promise.reject(new Error("connection reset")),
    } as unknown as typeof broken);
    expect(await appendPhotoUpload("e1", upload())).toBeNull();
    expect(await readPhotoUploadTotal("e1")).toBe(0);
    expect(console.error).toHaveBeenCalledWith(
      "[db] Neon appendPhotoUpload failed:",
      expect.any(Error),
    );
  });
});
