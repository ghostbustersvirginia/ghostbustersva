/**
 * Refreshing every thread's summary once after its format changes (the photo
 * line, PRD 021). Neon is PGlite; Redis and the refresh itself are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ photos: true }));
vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: { discordEnabled: () => true, photosEnabled: () => env.photos },
}));
const kv = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../src/lib/member-calendar/server/store", () => ({
  getRedis: () => ({
    get: async (key: string) => kv.get(key) ?? null,
    set: async (key: string, value: unknown, opts?: { nx?: boolean }) => {
      if (opts?.nx && kv.has(key)) return null;
      kv.set(key, value);
      return "OK";
    },
    del: async (key: string) => (kv.delete(key) ? 1 : 0),
  }),
}));
const refresh = vi.hoisted(() => ({ calls: [] as string[], result: "updated" as string }));
vi.mock("../src/lib/member-calendar/server/discord-refresh", () => ({
  requestThreadRefresh: async (key: string) => {
    refresh.calls.push(key);
    if (refresh.result === "throw") throw new Error("boom");
    return refresh.result;
  },
}));

import { discordThreads } from "../src/lib/db/schema";
import {
  SUMMARY_FORMAT,
  upgradeSummaries,
} from "../src/lib/member-calendar/server/discord-summary-upgrade";
import { createTestDb, type TestDb } from "./helpers/test-db";

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  kv.clear();
  refresh.calls.length = 0;
  refresh.result = "updated";
  env.photos = true;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await pg.db.insert(discordThreads).values(
    ["c", "a", "b"].map((key) => ({
      seriesKey: key,
      threadId: `t-${key}`,
      url: `https://discord.com/channels/1/${key}`,
      createdAt: new Date(),
    })),
  );
});
afterEach(async () => {
  await pg.close();
  vi.restoreAllMocks();
});

describe("upgradeSummaries", () => {
  it("refreshes every thread once, then does nothing", async () => {
    expect(await upgradeSummaries({ spacingMs: 0 })).toEqual({
      format: SUMMARY_FORMAT,
      refreshed: 3,
      results: { updated: 3 },
      finished: true,
    });
    expect(refresh.calls).toEqual(["a", "b", "c"]);
    expect(await upgradeSummaries({ spacingMs: 0 })).toEqual({ skipped: "done" });
    expect(refresh.calls).toHaveLength(3);
  });

  it("carries on where it stopped when time runs out", async () => {
    expect(await upgradeSummaries({ spacingMs: 0, budgetMs: -1 })).toMatchObject({
      refreshed: 0,
      finished: false,
    });
    // Each thread takes "10 seconds": a 15-second budget fits two.
    let reads = 0;
    const clock = () => (reads++ === 0 ? 0 : (reads - 2) * 10_000);
    expect(await upgradeSummaries({ spacingMs: 0, budgetMs: 15_000, clock })).toMatchObject({
      refreshed: 2,
      finished: false,
    });
    expect(await upgradeSummaries({ spacingMs: 0 })).toMatchObject({
      refreshed: 1,
      finished: true,
    });
    expect(refresh.calls).toEqual(["a", "b", "c"]);
  });

  it("counts a failed thread and goes on", async () => {
    refresh.result = "throw";
    expect(await upgradeSummaries({ spacingMs: 0 })).toMatchObject({
      results: { failed: 3 },
      finished: true,
    });
  });

  it("waits for photos to be set up, so it never marks the format done without the line", async () => {
    env.photos = false;
    expect(await upgradeSummaries({ spacingMs: 0 })).toEqual({ skipped: "disabled" });
    expect(refresh.calls).toEqual([]);
    env.photos = true;
    expect(await upgradeSummaries({ spacingMs: 0 })).toMatchObject({ finished: true });
  });

  it("one run at a time", async () => {
    kv.set("discord-summary-format-lock", "1");
    expect(await upgradeSummaries({ spacingMs: 0 })).toEqual({ skipped: "busy" });
  });
});
