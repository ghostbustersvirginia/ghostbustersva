# PRD 022: Move Lasting Records from Redis to Neon

**Status:** in-progress (phases 1–3 code done; production cutover pending)
**Author:** Jonathan Cook
**Date:** 2026-12-25

## Goal

Move the records the site needs to keep from Upstash Redis to a Neon Postgres database,
and leave short-lived state in Redis. Records are then kept for good instead of being
trimmed or expiring, organizers can query them with SQL, related data is linked and
checked by the database, and Redis stays well inside Upstash's size and command limits.

## Background

Redis holds two kinds of data today.

**Lasting records**, which Redis keeps only by trimming or expiring them:

| Data                       | Redis key(s)                                      | Today                                            |
| -------------------------- | ------------------------------------------------- | ------------------------------------------------ |
| Event edit log             | `event-edits`                                     | list, newest 2,000 kept; nothing reads it yet    |
| Late RSVP changes          | `rsvp-late-changes:<year>`                        | list per year, expires after the retention days  |
| Photo upload log and total | `photo-uploads:<eventId>`, `photo-uploads-total:` | list (newest 500) and a counter (PRD 021, R6)    |
| Discord account links      | `discord-link:<email>`, `discord-user:<id>`       | expire after 2 years; kept in step by `MULTI`    |
| Series subscriptions       | `member-series:<email>`                           | set, expires after 2 years                       |
| Discord thread records     | `discord-thread:<seriesKey>`                      | JSON per series (PRD 014, 017), no expiry        |
| Multi-day thread pointers  | `discord-thread-group:<eventId>`                  | each day's event points at its owner series      |
| Calendar board record      | `discord-calendar-board`                          | one JSON record: channel and message IDs, hashes |

**Short-lived state**, which Redis handles well and which **stays in Redis**:

- Locks: `calendar-sync-lock`, `discord-thread-lock:*`, `discord-refresh-lock:*`,
  `discord-day-group-lock:*`, `discord-calendar-board-lock`.
- Rate limits (`rl:*`, `@upstash/ratelimit`).
- Discord sign-in state (`discord-oauth-state:*`, 10 minutes).
- Refresh markers (`discord-refresh-dirty:*`, `discord-refresh-last:*`).
- The Discord sync job queue (`discord-sync-jobs`) and change signatures
  (`discord-sync-signatures`).
- Caches: `geo:*`, `maps-link:*`, `member-name:*`.
- RSVP change detection: `rsvp-status:*`, `rsvp-fp:*`.
- `calendar-watch-channel` and the Apollo sync marker.

The project has no database yet. All Redis access goes through `getRedis()` in
`store.ts`, which returns `null` when Redis isn't configured. Every caller logs a warning
and carries on, and this PRD keeps that behaviour for Neon.

## Decisions

| Question                 | Decision                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| What moves               | Logs, Discord links and series, Discord message records. RSVP snapshots and member names stay.      |
| Database layer           | Drizzle ORM on `@neondatabase/serverless` (HTTP driver), schema in TypeScript, generated migrations |
| Provisioning             | Neon from the Vercel Marketplace. Production uses `main`; every preview shares one `preview` branch |
| Local dev and tests      | Local dev uses a personal Neon dev branch through `.env.local`; vitest uses in-memory PGlite        |
| Retention                | Keep forever. `LATE_CHANGE_RETENTION_DAYS`, the 2,000-edit cap and the 500-upload cap go away       |
| Discord link expiry      | None. A link lasts until the member unlinks it                                                      |
| When Neon is unavailable | Same as Redis today: log a warning and carry on                                                     |
| Existing data            | A backfill script copies Redis into Neon, then the code switches; old keys are deleted later        |

## Scope

**In scope**

- Neon provisioning, the Drizzle setup, migrations, and a PGlite test harness.
- Tables, data access and backfill for the three groups above.
- Moving every reader and writer of those keys to Neon.
- Deleting the old Redis keys once each group has been checked.

**Out of scope**

- Anything in the "stays in Redis" list.
- New organizer reports or pages. The tables make them possible, but they get their own
  PRDs. The late-changes CSV keeps its current output.
- Moving the Discord sync queue to Vercel Queues or anything else.

## Phases

Each phase ships on its own: migration, code, backfill, switch, check, then Redis cleanup.

- **Phase 0. Foundation:** R1, R2.
- **Phase 1. Logs:** R3.
- **Phase 2. Discord links and series:** R4.
- **Phase 3. Discord message records:** R5.
- **R6** (backfill and cutover) applies to phases 1–3.

## Requirements

### R1. Provisioning and environments

1. Install Neon from the Vercel Marketplace on `gbva/gbva-site`, connected to
   **Production only**. It sets `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED`, plus
   `POSTGRES_*`, `PG*` and `NEON_*` variables the site doesn't use.
   - **Done:** resource `gbva-db`, Neon project `icy-morning-48879631`, region
     `aws-us-east-1` (next to the `iad1` functions), Neon Auth off.
2. Production uses the Neon `main` branch. Every preview deployment shares one `preview`
   branch, made from `main`, with no per-preview branches.
   - Preview's `DATABASE_URL` and `DATABASE_URL_UNPOOLED` are set by hand, as Secrets, to
     the `preview` branch.
   - **Done.** An earlier install connected Preview too, so previews would have migrated
     production. It was deleted and recreated this way.
3. Local dev uses a personal `dev-<name>` branch. Its URL goes in `.env.local`, never in a
   committed file. `.env.example` lists both variables, blank.
4. `docs/NEON_SETUP.md` gives the setup steps, like `docs/PHOTOS_SETUP.md`.

### R2. Database layer

1. Add `drizzle-orm`, `@neondatabase/serverless` and (dev) `drizzle-kit` and
   `@electric-sql/pglite`.
2. Put the schema in `src/lib/db/schema.ts` and migrations in `drizzle/`, generated with
   `drizzle-kit generate`. Migrations are reviewed and committed, never pushed directly.
3. `src/lib/db/client.ts` exports `getDb()`. It returns `null` when `DATABASE_URL` is
   missing, the same way `getRedis()` works. Read the URL through `readEnv`, so it works
   with `astro:env` and in scripts.
4. Migrations run in the Vercel build before `astro build`, in production and preview:
   `vercel.json` sets `buildCommand` to `npm run db:migrate && npm run build`.
   - `scripts/db-migrate.mjs` applies `drizzle/` with Drizzle's Neon HTTP migrator, using
     `DATABASE_URL_UNPOOLED` (or `DATABASE_URL`).
   - It skips when there's no URL or no migrations yet, and a failed migration fails the
     build.
   - It's plain JavaScript, so the build doesn't depend on Node's TypeScript support.

   Because
   previews share one branch, every migration must be **additive** (new tables, nullable
   or defaulted columns). A breaking change takes two releases: add, then remove.

5. Tests make a fresh PGlite database per file, apply the same migrations, and pass it to
   the code through a test hook in `client.ts`. No test touches the network.
   `createTestDb()` in `tests/helpers/test-db.ts` does this, and `setDbForTests()` is the
   hook.
6. Add npm scripts: `db:generate`, `db:migrate`, `db:studio`. The last two load
   `.env.local`.
7. The shared `Db` type covers both Neon and PGlite, so raw `db.execute()` results are
   untyped. Use the query builder, or type the rows where raw SQL is needed.
8. Neon's HTTP driver has no interactive transactions, and PGlite has no `db.batch()`.
   Where several writes must succeed or fail together, write them as **one statement**,
   using data-modifying CTEs (`with … insert … returning`). This works the same on both,
   as `insertPhotoUpload` does.

### R3. Logs (phase 1)

1. **`event_edits`**: `id` (identity), `at` (timestamptz), `action` (`edit`|`create`),
   `editor_email`, `event_id`, `scope`, `fields` (text[]), `notified`. Indexes on
   `(event_id, at)` and `(editor_email, at)`. `appendEventEdit` inserts one row.
2. **`late_rsvp_changes`**: one column per `LateChangeRecord` field (`event_id`,
   `event_title`, `raw_title`, `chapter`, `event_start`, `member_email`, `member_name`,
   `previous_status`, `new_status`, `changed_at`, `minutes_before_start`, `source`).
   Index on `changed_at`. `readLateChanges(from, to)` becomes a date-range query on
   `changed_at` instead of reading whole years, and the CSV route keeps its output.
3. **`photo_uploads`** (one row per batch): `id`, `event_id`, `at`, `member_email`,
   `member_name`, `note`, `failed`. **`photo_upload_items`**: `upload_id` (references
   `photo_uploads`, cascade delete), `file_name`, `media_item_id` (unique), `product_url`,
   `caption`.
   - The upload total becomes `count(*)` of items for the event, and the
     `photo-uploads-total` counter goes away.
   - `GET /api/photos/uploads` keeps its response shape. Entries come newest first and
     are paged at 100 per page (`?before=<id>`, with `nextBefore` in the response), not
     capped at 500. The organizers' log has a "Show older uploads" button.
   - "Newest first" means by upload time (`at`, then `id`), not by `id` alone. The
     backfill gives old batches newer IDs than live ones written before it ran. The
     `before` cursor compares `(at, id)`, and the index is `(event_id, at, id)`.
4. Remove `LATE_CHANGE_RETENTION_DAYS` from `env.ts`, `.env.example` and the docs.
5. Each table gets a unique key for the backfill (R6.3): `event_edits` on
   `(at, editor_email, event_id)`, `late_rsvp_changes` on
   `(event_id, member_email, changed_at, new_status)`, and `photo_uploads` on
   `(event_id, member_email, at)`.

### R4. Discord links and series (phase 2)

1. **`discord_links`**: `member_email` (primary key), `discord_id` (unique), `username`,
   `linked_at`. The unique constraint replaces the reverse key (`discord-user:*`) and the
   `MULTI` that kept the two in step. As today (PRD 010, R1.4), linking a Discord account
   that another member already linked **replaces** their link: their row is deleted, then
   the member's row is upserted. Those are two statements. If the second fails, the
   other member stays unlinked, which is where they'd end up anyway.
2. **`member_series`**: primary key `(member_email, series_key)`, plus `added_at`.
   `addMemberSeries` is an insert that does nothing on conflict, and `removeMemberSeries`
   deletes the row.
3. Unlinking deletes the member's `discord_links` row. Their `member_series` rows stay,
   as they do in Redis today.
4. Emails are stored normalized (`normalizeEmail`), the same way the Redis keys are.
5. The OAuth state (`discord-oauth-state:*`, 10 minutes) stays in Redis. Linking
   therefore needs the Discord variables, Redis **and** the database.
   `discordLinkingEnabled()` checks all three, and without them the routes report
   "unavailable", as before.
6. Until the cutover deletes the Redis keys (R6.4), a backfill rerun could copy back a
   link or series that was removed in Neon. So, best effort:
   - unlinking deletes the member's `discord-link:` and `discord-user:` keys;
   - linking an account taken from another member deletes that member's old Redis link;
   - `removeMemberSeries` removes the series from the Redis set.

   Remove this clean-up (`forgetInRedis` in `discord-store.ts`) once the keys are gone.

7. The backfill never overwrites Neon. A member who already has a link there keeps it,
   and a Discord account someone else has linked since stays theirs. Both count as
   "already there".

### R5. Discord message records (phase 3)

1. **`discord_threads`**: `series_key` (primary key), `thread_id`, `url`, `created_at`,
   `message_id`, `content_hash`, `event_signature`, `cancelled_posted` (default false),
   `days` (text[]), `updated_at`.
   - `thread_id` is **not** unique: two keys can name one thread, such as an Apollo
     thread set by PRD 015.
   - `updateThreadRecord` is one conditional `update … where series_key and thread_id`,
     so a late write can't land on a replacement thread. Redis used read-then-write.
2. **`discord_thread_pointers`**: `event_id` (primary key), `target_key`, with **no**
   foreign key. `days` stays a column on the record.
   - The planned `discord_thread_days` table, with a cascading foreign key, would have
     changed PRD 017's behaviour. A merge points a day at a key that itself points on
     (followed up to 3 hops), and pointers outlive a forgotten record. A cascade would
     silently drop those chains, so this is a faithful port of the Redis pointers.
3. **`discord_calendar_board`**: one row, `id` fixed at 1 by a check constraint,
   holding `channel_id` and `messages` (jsonb array of `{id, hash}`), plus `updated_at`.
4. Locks stay in Redis. Code that writes thread records still takes the Redis lock first,
   then writes to Neon. Thread creation, the multi-day sweep and the board need both.
   Without either, they do nothing (the board reports "disabled"), as they did
   without Redis.
5. If Neon fails, thread code acts as it does today when Redis fails: it treats the record
   as missing and logs a warning. A Neon outage while an event changes could therefore
   create a second thread for a series (see Risks).
6. **Redis fallback until the cutover.** A missing thread record makes the next RSVP
   create a **duplicate thread**, and a missing board record makes the board post again.
   So unlike phases 1–2, this group can't wait for the backfill.
   - Until the keys are deleted (R6.4), a record, pointer or board record that Neon
     lacks is read from the old Redis key and copied into Neon (`readRecords`,
     `readPointers`, `readBoard`). The deploy is safe on its own, and the backfill just
     finishes the copy.
   - Neon wins from then on.
   - `forgetThreadRecord` also deletes the Redis copy (when it names the same thread), or
     the fallback would bring it back.
   - While Redis keys remain, reads of keys with no record make a second round trip, to
     Redis. That's the same cost as before.

### R6. Backfill and cutover (phases 1–3)

1. `scripts/backfill-neon.ts` (`npm run backfill:neon -- --group logs|discord-links|discord-threads`)
   reads the group's Redis keys with `SCAN` and writes them to Neon.
2. It's a dry run unless given `--apply`, and it prints per-table counts: read, inserted,
   already there, skipped (with the reason). This is the same pattern as
   `apollo-thread-sync.ts`.
3. Inserts do nothing on conflict with the unique keys (R3.5, R4, R5), so the script can be
   run more than once.
4. Order for each group:
   1. Merge the migration and the code. The code writes only to Neon.
   2. Run the backfill against production straight after the deploy, which picks up
      anything written to Redis before the switch.
   3. Run it once more an hour later and check that it inserts nothing.
   4. After a week with no problems, delete that group's Redis keys with
      `--group <name> --delete-redis`. That flag deletes only keys whose data is
      already in Neon, and asks for confirmation.
5. The backfill also runs against the shared `preview` branch, from staging's Redis, so
   previews have realistic data.

## Acceptance Criteria

- [ ] `getDb()` returns `null` without `DATABASE_URL`, and every caller degrades as it does
      without Redis.
- [ ] Migrations run in production and preview builds; a build with an invalid migration
      fails.
- [ ] Event edits, late changes and photo uploads are written to Neon and never trimmed.
- [ ] The late-changes CSV gives the same rows for the same range before and after the switch.
- [ ] The photo upload total and organizer log match what Redis showed before the switch.
- [ ] One Discord account can't be linked to two members; linking, unlinking and series
      membership work as before.
- [ ] Discord threads, multi-day groups and the calendar board update the same existing
      messages after the switch, with no duplicate threads.
- [ ] The backfill is idempotent, and a second run inserts nothing.
- [ ] After cleanup, none of the moved Redis keys remain, and everything in the "stays in
      Redis" list still works.
- [ ] All tests pass on PGlite with no network.

## Risks

- **Duplicate threads during a Neon outage.** R5.5 keeps today's behaviour, which carries
  the same risk when Redis is down. If it happens, the fix is to delete the extra thread
  and rerun the backfill with the right record.
- **Shared preview branch.** Two open PRs with different migrations share one schema.
  Additive-only migrations (R2.4) keep that safe; a destructive change has to wait until
  older previews are gone.
- **Latency.** Neon's HTTP driver adds a round trip per query, and a cold compute can take
  a few hundred milliseconds to wake. Only writes to logs and reads of Discord records are
  on request paths, and none of them is on the calendar's main load.
- **Two services to run.** Redis stays for short-lived state, so the site now depends on
  both. Each degrades on its own.

## Implementation Notes

- Keep the public function names in `store.ts` and `discord-store.ts`
  (`appendEventEdit`, `readLateChanges`, `getDiscordLink`, …), so callers don't change.
  Move the Neon code to `src/lib/db/` and have those functions call it.
- `@neondatabase/serverless` over HTTP needs no connection pool, which suits Vercel
  Functions. Where several writes must succeed or fail together, such as replacing a
  thread's days, use one statement with CTEs (R2.8).
- `drizzle/meta/` is in `.prettierignore`, because drizzle-kit rewrites it on every
  `db:generate`.
- Phase 1 check on the `dev-cookie` branch (2026-12-25):
  - The logs backfill copied 34 edits, 6 late changes and 2 photo batches, with nothing
    skipped. A second run inserted nothing.
  - The late-changes CSV was byte-for-byte the same from Redis and from Neon.
  - Photo entries and totals matched.
- **After the cutover** (all groups' Redis keys deleted): remove the fallbacks and the
  Redis clean-up. That's `forgetInRedis` in `discord-store.ts`, the Redis parts of
  `readRecords`, `readPointers` and `forgetThreadRecord` in `discord-threads.ts`, and
  `readBoard`'s fallback in `discord-calendar-board.ts`.
- Phase 3 check on `dev-cookie` (2026-12-25):
  - The `discord-threads` backfill copied 22 thread records, 6 pointers and the board
    record, with nothing skipped. A second run inserted nothing.
  - Every record, pointer and the board matched Redis field for field.
- Phase 2 check on `dev-cookie` (2026-12-25):
  - The `discord-links` backfill copied 6 links and 98 series subscriptions (26
    members), with nothing skipped. A second run inserted nothing.
  - Every link, series set and reverse key matched Redis.
- PGlite is real Postgres compiled to WASM, so constraint and conflict behaviour in
  tests matches Neon.
