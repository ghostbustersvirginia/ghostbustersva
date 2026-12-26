/**
 * drizzle-kit config (PRD 022, R2.2). `npm run db:generate` writes reviewed SQL
 * migrations to /drizzle; `npm run db:studio` browses the database in .env.local.
 * Migrations are applied by scripts/db-migrate.mjs, never by `drizzle-kit push`.
 */
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/lib/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL ?? "",
  },
  strict: true,
  verbose: true,
});
