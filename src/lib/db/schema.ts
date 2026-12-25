/**
 * Neon Postgres schema (PRD 022). drizzle-kit reads this file to generate the
 * migrations in /drizzle; never push it to a database directly (R2.2).
 *
 * Tables arrive with each phase: logs (R3), Discord links and series (R4),
 * Discord message records (R5). Every migration must be additive, because all
 * previews share one Neon branch (R2.4).
 */
export {};
