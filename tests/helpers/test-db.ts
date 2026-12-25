/**
 * In-memory Postgres for tests (PRD 022, R2.5). Each call makes a fresh PGlite
 * database, applies the committed migrations, and hands it to getDb(). PGlite is
 * real Postgres compiled to WASM, so constraints behave as they do on Neon, and
 * nothing touches the network.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { setDbForTests, type Db } from "../../src/lib/db/client";
import * as schema from "../../src/lib/db/schema";

const MIGRATIONS = fileURLToPath(new URL("../../drizzle", import.meta.url));

export interface TestDb {
  db: Db;
  close: () => Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const pglite = new PGlite();
  const db = drizzle(pglite, { schema });
  if (existsSync(`${MIGRATIONS}/meta/_journal.json`)) {
    await migrate(db, { migrationsFolder: MIGRATIONS });
  }
  setDbForTests(db);
  return {
    db,
    close: async () => {
      setDbForTests(undefined);
      await pglite.close();
    },
  };
}
