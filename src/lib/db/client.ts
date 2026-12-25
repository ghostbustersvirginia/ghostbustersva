/**
 * Neon Postgres client (PRD 022, R2.3).
 *
 * Like getRedis(), getDb() returns null when the database isn't configured, and
 * callers log a warning and carry on without it. Queries go over Neon's HTTP
 * driver, which needs no connection pool on Vercel Functions. That driver has
 * no interactive transactions: use db.batch() for writes that must land together.
 */
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { readEnv } from "../member-calendar/server/env";
import * as schema from "./schema";

/** Any Drizzle Postgres database with our schema: Neon in the app, PGlite in tests. */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

let client: Db | null | undefined;

export function getDb(): Db | null {
  if (client !== undefined) return client;
  const url = readEnv("DATABASE_URL");
  client = url ? drizzle(neon(url), { schema }) : null;
  return client;
}

/** Tests pass a PGlite database here; undefined goes back to reading DATABASE_URL (R2.5). */
export function setDbForTests(db: Db | null | undefined): void {
  client = db;
}

/** Logs a failed query the way the Redis store does, then the caller carries on. */
export function warnDb(action: string, error: unknown): void {
  console.error(`[db] Neon ${action} failed:`, error);
}
