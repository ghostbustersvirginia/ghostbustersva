import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backfill, deleteCopiedKeys, type BackfillRedis } from "../src/lib/db/backfill";
import { findDiscordLink, listMemberSeries, upsertDiscordLink } from "../src/lib/db/discord-links";
import {
  saveBoard,
  selectBoard,
  selectPointers,
  selectThreads,
  upsertThread,
} from "../src/lib/db/discord-threads";
import { readLateChanges, readPhotoUploads, readPhotoUploadTotal } from "../src/lib/db/logs";
import { eventEdits } from "../src/lib/db/schema";
import { createTestDb, type TestDb } from "./helpers/test-db";

/**
 * Just enough of Upstash: lists (arrays), sets (Set), strings (anything else),
 * glob SCAN in two pages, DEL.
 */
function fakeRedis(values: Record<string, unknown>): BackfillRedis & { keys: () => string[] } {
  const store = new Map<string, unknown>(Object.entries(values));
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
    async get<T>(key: string) {
      return (store.get(key) ?? null) as T | null;
    },
    async smembers(key: string) {
      return [...((store.get(key) as Set<unknown>) ?? [])];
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

describe("backfill discord-links (PRD 022, R4, R6)", () => {
  const link = (id: string, linkedAt = 1_700_000_000_000) => ({
    id,
    username: `u-${id}`,
    linkedAt,
  });

  function linked() {
    return fakeRedis({
      // Upstash parses JSON values; older writes may come back as strings.
      "discord-link:a@gmail.com": link("d-a"),
      "discord-user:d-a": "a@gmail.com",
      "discord-link:b@gmail.com": JSON.stringify(link("d-b")),
      "discord-user:d-b": "b@gmail.com",
      "member-series:a@gmail.com": new Set(["series1", "evt2"]),
      "member-series:c@gmail.com": new Set(["series1"]),
      "event-edits": [],
    });
  }

  it("copies links and series, and a second run inserts nothing", async () => {
    const redis = linked();
    const first = await backfill("discord-links", redis, testDb.db, { apply: true });
    expect(first.tables.map((t) => [t.table, t.read, t.inserted, t.alreadyThere])).toEqual([
      ["discord_links", 2, 2, 0],
      ["member_series", 3, 3, 0],
    ]);
    expect(await findDiscordLink(testDb.db, "a@gmail.com")).toEqual(link("d-a"));
    expect((await listMemberSeries(testDb.db, "a@gmail.com")).sort()).toEqual(["evt2", "series1"]);

    const second = await backfill("discord-links", redis, testDb.db, { apply: true });
    expect(second.tables.map((t) => [t.inserted, t.alreadyThere])).toEqual([
      [0, 2],
      [0, 3],
    ]);
  });

  it("never overwrites newer links made in Neon after the switch", async () => {
    // Since the switch, a@ re-linked another account and c@ took b@'s.
    await upsertDiscordLink(testDb.db, "a@gmail.com", link("d-new", 1_800_000_000_000));
    await upsertDiscordLink(testDb.db, "c@gmail.com", link("d-b", 1_800_000_000_000));

    const report = await backfill("discord-links", linked(), testDb.db, { apply: true });
    expect(report.tables[0]).toMatchObject({ inserted: 0, alreadyThere: 2, skipped: [] });
    expect((await findDiscordLink(testDb.db, "a@gmail.com"))?.id).toBe("d-new");
    expect(await findDiscordLink(testDb.db, "b@gmail.com")).toBeNull();
    expect((await findDiscordLink(testDb.db, "c@gmail.com"))?.id).toBe("d-b");
  });

  it("deletes the reverse keys only when every link is copied", async () => {
    const redis = linked();
    const { copiedKeys } = await backfill("discord-links", redis, testDb.db, { apply: true });
    expect(copiedKeys.sort()).toEqual([
      "discord-link:a@gmail.com",
      "discord-link:b@gmail.com",
      "discord-user:d-a",
      "discord-user:d-b",
      "member-series:a@gmail.com",
      "member-series:c@gmail.com",
    ]);

    const broken = fakeRedis({
      "discord-link:a@gmail.com": { username: "no id" },
      "discord-user:d-a": "a@gmail.com",
    });
    const report = await backfill("discord-links", broken, testDb.db, { apply: true });
    expect(report.tables[0]?.skipped).toEqual([
      { key: "discord-link:a@gmail.com", reason: "missing id or username" },
    ]);
    expect(report.copiedKeys).toEqual([]);
  });

  it("writes nothing on a dry run", async () => {
    const report = await backfill("discord-links", linked(), testDb.db, { apply: false });
    expect(report.tables.map((t) => [t.read, t.inserted])).toEqual([
      [2, 0],
      [3, 0],
    ]);
    expect(await findDiscordLink(testDb.db, "a@gmail.com")).toBeNull();
  });
});

describe("backfill discord-threads (PRD 022, R5, R6)", () => {
  const record = (threadId: string, extra: object = {}) => ({
    threadId,
    url: `https://discord.com/channels/1/${threadId}`,
    createdAt: 1_700_000_000_000,
    ...extra,
  });

  function threaded() {
    return fakeRedis({
      "discord-thread:sat1": record("t-1", { messageId: "m-1", days: ["sat1", "sun1"] }),
      "discord-thread:evt": JSON.stringify(record("t-2", { cancelledPosted: true })),
      "discord-thread:bad": { url: "no thread id" },
      // Locks share the prefix but aren't records.
      "discord-thread-lock:evt": "owner",
      "discord-thread-group:sun1": "sat1",
      "discord-calendar-board": { channelId: "c1", messages: [{ id: "1", hash: "h" }] },
      "discord-calendar-board-lock": "owner",
    });
  }

  it("copies records, pointers and the board, then a second run inserts nothing", async () => {
    const redis = threaded();
    const first = await backfill("discord-threads", redis, testDb.db, { apply: true });
    expect(first.tables.map((t) => [t.table, t.read, t.inserted, t.skipped.length])).toEqual([
      ["discord_threads", 3, 2, 1],
      ["discord_thread_pointers", 1, 1, 0],
      ["discord_calendar_board", 1, 1, 0],
    ]);
    expect((await selectThreads(testDb.db, ["sat1"])).get("sat1")).toEqual(
      record("t-1", { messageId: "m-1", days: ["sat1", "sun1"] }),
    );
    expect((await selectPointers(testDb.db, ["sun1"])).get("sun1")).toBe("sat1");
    expect((await selectBoard(testDb.db))?.channelId).toBe("c1");

    const second = await backfill("discord-threads", redis, testDb.db, { apply: true });
    expect(second.tables.map((t) => [t.inserted, t.alreadyThere])).toEqual([
      [0, 2],
      [0, 1],
      [0, 1],
    ]);
    // The bad record stays; locks are never touched.
    expect(second.copiedKeys.sort()).toEqual([
      "discord-calendar-board",
      "discord-thread-group:sun1",
      "discord-thread:evt",
      "discord-thread:sat1",
    ]);
  });

  it("never overwrites what the site wrote to Neon since the switch", async () => {
    await upsertThread(testDb.db, "sat1", record("t-new"));
    await saveBoard(testDb.db, { channelId: "c2", messages: [] });
    await backfill("discord-threads", threaded(), testDb.db, { apply: true });
    expect((await selectThreads(testDb.db, ["sat1"])).get("sat1")?.threadId).toBe("t-new");
    expect((await selectBoard(testDb.db))?.channelId).toBe("c2");
  });
});
