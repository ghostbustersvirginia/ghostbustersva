/**
 * Applies the committed migrations in /drizzle to Neon (PRD 022, R2.4).
 *
 * Runs before `astro build` on Vercel, in production and preview, and locally
 * with `npm run db:migrate` (which loads .env.local). Plain JavaScript, so the
 * build doesn't rely on Node's TypeScript support.
 *
 * - No DATABASE_URL_UNPOOLED or DATABASE_URL: skips, so builds without a
 *   database (CI, a fresh clone) still work.
 * - No migrations yet: skips.
 * - A migration fails: exits 1, which fails the build.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { migrate } from "drizzle-orm/neon-http/migrator";

export const MIGRATIONS_FOLDER = "drizzle";

/** @returns {Promise<"skipped-no-url" | "skipped-no-migrations" | "migrated">} */
export async function migrateDatabase({
  env = process.env,
  migrationsFolder = MIGRATIONS_FOLDER,
  log = console.log,
  run = async (url, folder) => migrate(drizzle(neon(url)), { migrationsFolder: folder }),
} = {}) {
  const url = env.DATABASE_URL_UNPOOLED?.trim() || env.DATABASE_URL?.trim();
  if (!url) {
    log("[db:migrate] No DATABASE_URL; skipping migrations.");
    return "skipped-no-url";
  }
  if (!existsSync(resolve(migrationsFolder, "meta", "_journal.json"))) {
    log("[db:migrate] No migrations yet; skipping.");
    return "skipped-no-migrations";
  }
  const where = env.VERCEL_ENV ?? "local";
  log(`[db:migrate] Applying migrations (${where})…`);
  await run(url, migrationsFolder);
  log("[db:migrate] Migrations are up to date.");
  return "migrated";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  migrateDatabase().catch((error) => {
    console.error("[db:migrate] Migration failed:", error);
    process.exit(1);
  });
}
