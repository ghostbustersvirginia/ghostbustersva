/**
 * Copies a group of Redis records into Neon (PRD 022, R6).
 *
 *   npm run backfill:neon -- --group logs                  (dry run: reads and checks only)
 *   npm run backfill:neon -- --group logs --apply          (copies; safe to repeat)
 *   npm run backfill:neon -- --group logs --delete-redis   (copies, then deletes copied keys)
 *
 * Uses DATABASE_URL and the Upstash variables from .env.local. To target
 * production or preview, pull that environment's variables to a file and pass it;
 * its values win over .env.local:
 *
 *   vercel env pull .env.backfill.local --environment=production
 *   npm run backfill:neon -- --group logs --apply --env-file .env.backfill.local
 *
 * Delete that file afterwards. Preview's DATABASE_URL is a Secret and doesn't pull:
 * see docs/NEON_SETUP.md.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseEnv } from "node:util";
import {
  BACKFILL_GROUPS,
  backfill,
  deleteCopiedKeys,
  type BackfillGroup,
  type BackfillRedis,
} from "../src/lib/db/backfill";
import { getDb } from "../src/lib/db/client";
import { getRedis } from "../src/lib/member-calendar/server/store";

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

const group = option("--group") as BackfillGroup | undefined;
const deleteRedis = args.includes("--delete-redis");
const apply = args.includes("--apply") || deleteRedis;
const envFile = option("--env-file");

if (!group || !BACKFILL_GROUPS.includes(group)) {
  console.error(`Usage: npm run backfill:neon -- --group ${BACKFILL_GROUPS.join("|")} [--apply]`);
  console.error("       [--delete-redis] [--env-file <path>]");
  process.exit(2);
}

if (envFile) {
  for (const [name, value] of Object.entries(parseEnv(readFileSync(envFile, "utf8")))) {
    if (value !== undefined) process.env[name] = value;
  }
}

const hostOf = (url: string | undefined) => {
  try {
    return url ? new URL(url).hostname : "(not set)";
  } catch {
    return "(invalid URL)";
  }
};

const db = getDb();
const redis = getRedis();
if (!db || !redis) {
  console.error(
    `Missing ${!db ? "DATABASE_URL" : ""}${!db && !redis ? " and " : ""}${
      !redis ? "the Upstash Redis variables" : ""
    }.`,
  );
  process.exit(1);
}

console.log(`Group:  ${group}${apply ? "" : " (dry run)"}`);
console.log(`Redis:  ${hostOf(process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL)}`);
console.log(`Neon:   ${hostOf(process.env.DATABASE_URL)}\n`);

const report = await backfill(group, redis as unknown as BackfillRedis, db, { apply });

console.log("| Table | Read | Inserted | Already there | Skipped |");
console.log("| --- | ---: | ---: | ---: | ---: |");
for (const t of report.tables) {
  const inserted = apply ? String(t.inserted) : "–";
  const there = apply ? String(t.alreadyThere) : "–";
  console.log(`| ${t.table} | ${t.read} | ${inserted} | ${there} | ${t.skipped.length} |`);
}
for (const t of report.tables) {
  for (const s of t.skipped) console.log(`  skipped in ${s.key}: ${s.reason}`);
}

if (!apply) {
  console.log("\nNothing was written. Rerun with --apply to copy these records.");
  process.exit(0);
}

console.log(`\n${report.copiedKeys.length} Redis keys are fully copied to Neon.`);
if (!deleteRedis || report.copiedKeys.length === 0) process.exit(0);

if (!process.stdin.isTTY) {
  console.error("--delete-redis asks for confirmation; run it in a terminal.");
  process.exit(1);
}
const rl = createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question(
  `Delete these ${report.copiedKeys.length} keys from Redis? Type DELETE to confirm: `,
);
rl.close();
if (answer.trim() !== "DELETE") {
  console.log("Nothing was deleted.");
  process.exit(0);
}
console.log(
  `Deleted ${await deleteCopiedKeys(redis as unknown as BackfillRedis, report.copiedKeys)} keys.`,
);
