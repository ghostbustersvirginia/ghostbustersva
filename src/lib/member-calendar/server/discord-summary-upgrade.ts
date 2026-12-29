/**
 * Brings every thread's summary up to date after the summary's format changes,
 * rather than waiting for each thread's next RSVP or edit. The daily Discord
 * cron runs it; it does nothing once the current format is done.
 *
 * Bump SUMMARY_FORMAT when renderSummary's output changes for existing
 * threads. Threads are refreshed in key order within a time budget; the last
 * key done is kept in Redis, so a long list carries on at the next run. Each
 * refresh is the normal one: it skips text that wouldn't change and leaves
 * archived threads alone.
 */
import { getDb } from "../../db/client";
import { selectThreadKeysAfter } from "../../db/discord-threads";
import { requestThreadRefresh } from "./discord-refresh";
import { memberEnv } from "./env";
import { getRedis } from "./store";

/** The photo upload line (PRD 021), December 2026. */
export const SUMMARY_FORMAT = "2026-12-photo-line";

const DONE_KEY = "discord-summary-format";
const CURSOR_KEY = "discord-summary-format-cursor";
const LOCK_KEY = "discord-summary-format-lock";
const PAGE = 25;
/** Leaves the cron's function time for the rest of its work. */
export const UPGRADE_BUDGET_MS = 150_000;
const SPACING_MS = 500;

export type UpgradeResult =
  | { skipped: "disabled" | "done" | "busy" }
  | { format: string; refreshed: number; results: Record<string, number>; finished: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function upgradeSummaries(
  options: { budgetMs?: number; spacingMs?: number; clock?: () => number } = {},
): Promise<UpgradeResult> {
  const clock = options.clock ?? Date.now;
  const budget = options.budgetMs ?? UPGRADE_BUDGET_MS;
  const spacing = options.spacingMs ?? SPACING_MS;
  const redis = getRedis();
  const db = getDb();
  // The photo line only renders with photos set up: marking the format done
  // without it would skip the threads for good.
  if (!memberEnv.discordEnabled() || !memberEnv.photosEnabled() || !redis || !db) {
    return { skipped: "disabled" };
  }
  if ((await redis.get(DONE_KEY)) === SUMMARY_FORMAT) return { skipped: "done" };
  if ((await redis.set(LOCK_KEY, "1", { nx: true, ex: 600 })) !== "OK") return { skipped: "busy" };

  const started = clock();
  const results: Record<string, number> = {};
  let refreshed = 0;
  try {
    const saved = await redis.get<{ format: string; after: string } | null>(CURSOR_KEY);
    let after = saved?.format === SUMMARY_FORMAT ? saved.after : null;
    for (;;) {
      const keys = await selectThreadKeysAfter(db, after, PAGE);
      if (keys.length === 0) {
        await redis.set(DONE_KEY, SUMMARY_FORMAT);
        await redis.del(CURSOR_KEY);
        console.log(`[discord] summaries upgraded to ${SUMMARY_FORMAT}:`, results);
        return { format: SUMMARY_FORMAT, refreshed, results, finished: true };
      }
      for (const key of keys) {
        if (clock() - started > budget) {
          return { format: SUMMARY_FORMAT, refreshed, results, finished: false };
        }
        let result: string;
        try {
          result = await requestThreadRefresh(key);
        } catch (error) {
          console.error(`[discord] summary upgrade for ${key} failed:`, error);
          result = "failed";
        }
        results[result] = (results[result] ?? 0) + 1;
        refreshed++;
        after = key;
        await redis.set(CURSOR_KEY, { format: SUMMARY_FORMAT, after });
        if (spacing > 0) await sleep(spacing);
      }
    }
  } finally {
    await redis.del(LOCK_KEY);
  }
}
