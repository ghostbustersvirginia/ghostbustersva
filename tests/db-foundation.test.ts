import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDb, setDbForTests } from "../src/lib/db/client";
import { migrateDatabase } from "../scripts/db-migrate.mjs";
import { createTestDb } from "./helpers/test-db";

afterEach(() => {
  vi.unstubAllEnvs();
  setDbForTests(undefined);
});

describe("getDb (PRD 022, R2.3)", () => {
  it("returns null without DATABASE_URL", () => {
    vi.stubEnv("DATABASE_URL", "");
    expect(getDb()).toBeNull();
  });

  it("builds a client from DATABASE_URL without connecting", () => {
    vi.stubEnv("DATABASE_URL", "postgresql://user:pass@ep-test.us-east-1.aws.neon.tech/db");
    const db = getDb();
    expect(db).not.toBeNull();
    expect(getDb()).toBe(db);
  });
});

describe("createTestDb (R2.5)", () => {
  it("gives getDb() a working in-memory Postgres", async () => {
    const { db, close } = await createTestDb();
    try {
      expect(getDb()).toBe(db);
      // Raw execute() results differ by driver, so the shared Db type leaves them unknown.
      const result = (await db.execute(sql`select 1 as one`)) as { rows: { one: number }[] };
      expect(result.rows[0]?.one).toBe(1);
    } finally {
      await close();
    }
    vi.stubEnv("DATABASE_URL", "");
    expect(getDb()).toBeNull();
  });
});

describe("migrateDatabase (R2.4)", () => {
  const quiet = () => {};

  it("skips without a database URL", async () => {
    const run = vi.fn();
    const outcome = await migrateDatabase({ env: {}, log: quiet, run });
    expect(outcome).toBe("skipped-no-url");
    expect(run).not.toHaveBeenCalled();
  });

  it("skips when there are no migrations yet", async () => {
    const run = vi.fn();
    const empty = mkdtempSync(join(tmpdir(), "gbva-migrations-"));
    const outcome = await migrateDatabase({
      env: { DATABASE_URL: "postgresql://x" },
      migrationsFolder: empty,
      log: quiet,
      run,
    });
    expect(outcome).toBe("skipped-no-migrations");
    expect(run).not.toHaveBeenCalled();
  });

  it("prefers the unpooled URL and applies migrations", async () => {
    const folder = mkdtempSync(join(tmpdir(), "gbva-migrations-"));
    mkdirSync(join(folder, "meta"));
    writeFileSync(join(folder, "meta", "_journal.json"), "{}");
    const run = vi.fn().mockResolvedValue(undefined);
    const outcome = await migrateDatabase({
      env: { DATABASE_URL: "postgresql://pooled", DATABASE_URL_UNPOOLED: "postgresql://direct" },
      migrationsFolder: folder,
      log: quiet,
      run,
    });
    expect(outcome).toBe("migrated");
    expect(run).toHaveBeenCalledWith("postgresql://direct", folder);
  });

  it("lets a failed migration reject, so the build fails", async () => {
    const folder = mkdtempSync(join(tmpdir(), "gbva-migrations-"));
    mkdirSync(join(folder, "meta"));
    writeFileSync(join(folder, "meta", "_journal.json"), "{}");
    const run = vi.fn().mockRejectedValue(new Error("syntax error"));
    await expect(
      migrateDatabase({
        env: { DATABASE_URL: "postgresql://x" },
        migrationsFolder: folder,
        log: quiet,
        run,
      }),
    ).rejects.toThrow("syntax error");
  });
});
