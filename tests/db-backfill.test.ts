import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backfill, deleteCopiedKeys, type BackfillRedis } from "../src/lib/db/backfill";
import { readLateChanges, readPhotoUploads, readPhotoUploadTotal } from "../src/lib/db/logs";
import { eventEdits } from "../src/lib/db/schema";
import { createTestDb, type TestDb } from "./helpers/test-db";

/** Just enough of Upstash: lists, glob SCAN in two pages, DEL. */
function fakeRedis(lists: Record<string, unknown[]>): BackfillRedis & { keys: () => string[] } {
  const store = new Map(Object.entries(lists));
  return {
    keys: () => [...store.keys()].sort(),
    async scan(cursor, { match }) {
      const re = new RegExp(
        `^${match.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
      );
      const all = [...store.keys()].filter((k) => re.test(k)).sort();
      const half = Math.ceil(all.length / 2);
      return String(cursor) === "0" && all.length > 1
        ? ["1", all.slice(0, half)]
        : ["0", all.slice(String(cursor) === "0" ? 0 : half)];
    },
    async lrange<T>(key: string) {
      return (store.get(key) ?? []) as T[];
    },
    async del(...keys: string[]) {
      let n = 0;
      for (const key of keys) if (store.delete(key)) n++;
      return n;
    },
  };
}

const edit = {
  at: "2026-12-20T15:00:00.000Z",
  action: "edit",
  editor: "officer@gbva.com",
  eventId: "e1",
  scope: "single",
  fields: ["title"],
  notified: false,
};
const late = (changedAt: string) => ({
  eventId: "e1",
  eventTitle: "Parade",
  rawTitle: "Parade",
  chapter: null,
  eventStart: "2026-12-20",
  memberEmail: "pat@gmail.com",
  memberName: "Pat",
  previousStatus: "accepted",
  newStatus: "declined",
  changedAt,
  minutesBeforeStart: 45,
  source: "google",
});
const photo = {
  at: "2026-12-21T01:00:00.000Z",
  email: "pat@gmail.com",
  name: "Pat",
  note: "",
  failed: 0,
  photos: [{ fileName: "a.jpg", mediaItemId: "m-a", productUrl: "https://p/a", caption: "Hi" }],
};

let testDb: TestDb;
beforeEach(async () => {
  testDb = await createTestDb();
});
afterEach(async () => {
  await testDb.close();
});

function seeded() {
  return fakeRedis({
    // Upstash returns parsed objects; older entries may be strings.
    "event-edits": [edit, JSON.stringify({ ...edit, at: "2026-12-20T16:00:00.000Z" })],
    "rsvp-late-changes:2025": [late("2025-11-01T12:00:00.000Z")],
    "rsvp-late-changes:2026": [late("2026-12-20T13:15:00.000Z"), "{not json"],
    "photo-uploads:e1": [photo],
    "photo-uploads-total:e1": [],
    "discord-link:pat@gmail.com": [],
  });
}

describe("backfill logs (PRD 022, R6)", () => {
  it("reads and checks without writing on a dry run", async () => {
    const report = await backfill("logs", seeded(), testDb.db, { apply: false });
    expect(report.tables.map((t) => [t.table, t.read, t.inserted, t.skipped.length])).toEqual([
      ["event_edits", 2, 0, 0],
      ["late_rsvp_changes", 3, 0, 1],
      ["photo_uploads", 1, 0, 0],
    ]);
    expect(report.copiedKeys).toEqual([]);
    expect(await testDb.db.select().from(eventEdits)).toEqual([]);
  });

  it("copies everything valid, then a second run inserts nothing (R6.3)", async () => {
    const redis = seeded();
    const first = await backfill("logs", redis, testDb.db, { apply: true });
    expect(first.tables.map((t) => [t.table, t.inserted, t.alreadyThere])).toEqual([
      ["event_edits", 2, 0],
      ["late_rsvp_changes", 2, 0],
      ["photo_uploads", 1, 0],
    ]);
    expect(first.tables[1]?.skipped).toEqual([
      { key: "rsvp-late-changes:2026", reason: "not a JSON object" },
    ]);

    const second = await backfill("logs", redis, testDb.db, { apply: true });
    expect(second.tables.map((t) => [t.inserted, t.alreadyThere])).toEqual([
      [0, 2],
      [0, 2],
      [0, 1],
    ]);

    expect(await readLateChanges(new Date(0), new Date("2030-01-01"))).toHaveLength(2);
    expect(await readPhotoUploadTotal("e1")).toBe(1);
    expect((await readPhotoUploads("e1")).entries[0]?.photos[0]?.caption).toBe("Hi");
  });

  it("offers only fully copied keys for deletion, with photo totals (R6.4)", async () => {
    const redis = seeded();
    const { copiedKeys } = await backfill("logs", redis, testDb.db, { apply: true });
    // rsvp-late-changes:2026 has a bad entry, so it stays.
    expect(copiedKeys.sort()).toEqual([
      "event-edits",
      "photo-uploads-total:e1",
      "photo-uploads:e1",
      "rsvp-late-changes:2025",
    ]);
    expect(await deleteCopiedKeys(redis, copiedKeys)).toBe(4);
    expect(redis.keys()).toEqual(["discord-link:pat@gmail.com", "rsvp-late-changes:2026"]);
  });
});
