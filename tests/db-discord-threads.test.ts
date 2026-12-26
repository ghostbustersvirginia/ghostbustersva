import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "./helpers/test-db";

/* Old Redis records, as the site wrote them before PRD 022, R5. */
const kv = vi.hoisted(() => new Map<string, string>());
const redisOn = vi.hoisted(() => ({ value: true }));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  getRedis: () =>
    redisOn.value
      ? {
          get: async (key: string) => kv.get(key) ?? null,
          mget: async (...keys: string[]) => keys.map((key) => kv.get(key) ?? null),
          del: async (...keys: string[]) => keys.filter((key) => kv.delete(key)).length,
        }
      : null,
}));
vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: { discordEnabled: () => true },
}));

import {
  insertBoardIfAbsent,
  patchThread,
  selectBoard,
  selectPointers,
  selectThreads,
  upsertThread,
} from "../src/lib/db/discord-threads";
import {
  forgetThreadRecord,
  getThreadRecord,
  getThreadRecords,
  replaceThreadRecord,
  resolveThreadKeys,
  setThreadPointers,
  updateThreadRecord,
} from "../src/lib/member-calendar/server/discord-threads";

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  kv.clear();
  redisOn.value = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await pg.close();
  vi.restoreAllMocks();
});

const full = {
  threadId: "t-1",
  url: "https://discord.com/channels/1/t-1",
  createdAt: 1_700_000_000_000,
  messageId: "m-1",
  contentHash: "abc",
  eventSignature: "sig",
  cancelledPosted: true,
  days: ["sat1", "sun1"],
};

describe("thread records in Neon (PRD 022, R5.1)", () => {
  it("round-trips every field, and leaves unset ones out", async () => {
    await upsertThread(pg.db, "sat1", full);
    await upsertThread(pg.db, "evt", { threadId: "t-2", url: "u", createdAt: 5 });
    const records = await selectThreads(pg.db, ["sat1", "evt", "none"]);
    expect(records.get("sat1")).toEqual(full);
    expect(records.get("evt")).toEqual({ threadId: "t-2", url: "u", createdAt: 5 });
    expect(records.has("none")).toBe(false);
  });

  it("lets two keys name one thread (an Apollo thread, PRD 015)", async () => {
    await upsertThread(pg.db, "a", { threadId: "t-1", url: "u", createdAt: 1 });
    await upsertThread(pg.db, "b", { threadId: "t-1", url: "u", createdAt: 1 });
    expect((await selectThreads(pg.db, ["a", "b"])).size).toBe(2);
  });

  it("patches only while the record names the thread, and undefined clears", async () => {
    await upsertThread(pg.db, "evt", full);
    expect(await patchThread(pg.db, "evt", "other", { contentHash: "x" })).toBeNull();
    expect(
      await patchThread(pg.db, "evt", "t-1", { messageId: undefined, cancelledPosted: false }),
    ).toEqual({ ...full, messageId: undefined, cancelledPosted: undefined });
    const { messageId: _m, cancelledPosted: _c, ...rest } = full;
    expect((await selectThreads(pg.db, ["evt"])).get("evt")).toEqual(rest);
  });

  it("replaces a record and its old fields", async () => {
    await upsertThread(pg.db, "evt", full);
    await replaceThreadRecord("evt", { threadId: "t-9", url: "u9" }, 42);
    expect(await getThreadRecord("evt")).toEqual({ threadId: "t-9", url: "u9", createdAt: 42 });
  });
});

describe("Redis fallback until the cutover (R5.6)", () => {
  it("copies a record found only in Redis into Neon", async () => {
    kv.set("discord-thread:evt", JSON.stringify(full));
    expect(await getThreadRecord("evt")).toEqual(full);
    expect((await selectThreads(pg.db, ["evt"])).get("evt")).toEqual(full);
    // Neon wins from now on, even if Redis is stale.
    kv.set("discord-thread:evt", JSON.stringify({ ...full, threadId: "stale" }));
    expect((await getThreadRecords(["evt"])).get("evt")?.threadId).toBe("t-1");
  });

  it("follows and copies Redis pointers, chains included", async () => {
    kv.set("discord-thread-group:c", "b");
    kv.set("discord-thread-group:b", "a");
    await setThreadPointers("a", ["d"]);
    const owners = await resolveThreadKeys(["c", "d", "x"]);
    expect(Object.fromEntries(owners)).toEqual({ c: "a", d: "a", x: "x" });
    expect(Object.fromEntries(await selectPointers(pg.db, ["b", "c", "d"]))).toEqual({
      b: "a",
      c: "b",
      d: "a",
    });
  });

  it("forgetting a record clears the Redis copy, so it doesn't come back", async () => {
    kv.set("discord-thread:evt", JSON.stringify(full));
    await getThreadRecord("evt");
    await forgetThreadRecord("evt", "t-1");
    expect(kv.has("discord-thread:evt")).toBe(false);
    expect(await getThreadRecord("evt")).toBeNull();
  });

  it("leaves a Redis copy that names a different thread", async () => {
    kv.set("discord-thread:evt", JSON.stringify({ ...full, threadId: "t-new" }));
    await forgetThreadRecord("evt", "t-1");
    expect(kv.has("discord-thread:evt")).toBe(true);
  });

  it("updates a record that's still only in Redis", async () => {
    kv.set("discord-thread:evt", JSON.stringify({ threadId: "t-1", url: "u", createdAt: 1 }));
    expect(await updateThreadRecord("evt", "t-1", { contentHash: "h" })).toEqual({
      threadId: "t-1",
      url: "u",
      createdAt: 1,
      contentHash: "h",
    });
    expect(await updateThreadRecord("evt", "other", { contentHash: "x" })).toBeNull();
  });

  it("works without Redis, and without the database returns nothing", async () => {
    redisOn.value = false;
    await upsertThread(pg.db, "evt", full);
    expect(await getThreadRecord("evt")).toEqual(full);
    const { setDbForTests } = await import("../src/lib/db/client");
    setDbForTests(null);
    expect(await getThreadRecord("evt")).toBeNull();
    expect((await getThreadRecords(["evt"])).size).toBe(0);
    expect(Object.fromEntries(await resolveThreadKeys(["evt"]))).toEqual({ evt: "evt" });
  });
});

describe("calendar board record (R5.3)", () => {
  it("keeps one row, and a backfill never overwrites it", async () => {
    expect(await insertBoardIfAbsent(pg.db, { channelId: "c1", messages: [] })).toBe(true);
    expect(
      await insertBoardIfAbsent(pg.db, { channelId: "c2", messages: [{ id: "1", hash: "h" }] }),
    ).toBe(false);
    expect(await selectBoard(pg.db)).toEqual({ channelId: "c1", messages: [] });
  });
});
