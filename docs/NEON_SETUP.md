# Neon Postgres Setup (PRD 022)

The site keeps lasting records (logs, Discord links, Discord message records) in a Neon
Postgres database. Short-lived state stays in Redis. This checklist covers the three
databases the site uses and how to check them.

The repo is public. Keep database URLs in `.env.local` and Vercel only, and leave them
empty in `.env.example`.

## Why it's set up this way

- **One Neon project, three branches.** A Neon branch is a copy-on-write copy of the
  database with its own connection URL.
  - `main` is production's data.
  - `preview` is shared by every preview deployment and by staging.
  - `dev-<name>` is yours, for local development.
- **Previews share one branch.** That's cheaper and simpler than a branch per preview,
  but two open PRs then share one schema. So every migration must only **add** things
  (tables, or columns that are nullable or have a default). Removing or renaming takes
  two releases.
- **Migrations run in the build.** `vercel.json` runs `npm run db:migrate` before
  `astro build`, in production and preview. A failed migration fails the build, so a
  broken schema is never deployed. Without a database URL, the step is skipped.
- **The site only reads `DATABASE_URL`.** The integration sets many other variables
  (`POSTGRES_*`, `PG*`, `NEON_*`). The site ignores them. The migrate script uses
  `DATABASE_URL_UNPOOLED` when it's set.

## 1. Neon integration

- [x] Neon is installed from the Vercel Marketplace as resource `gbva-db` (Neon project
      `icy-morning-48879631`, region `aws-us-east-1`, next to the site's `iad1`
      functions). Neon Auth is off.
- [x] It's connected to `gbva-site` for **Production only**, so the integration sets
      `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and its other variables for Production, all
      pointing at the `main` branch. The integration stores them as Config, not Secret.

To recreate it from the CLI:

```sh
vercel integration add neon --name gbva-db --environment production \
  --metadata region=iad1 --metadata auth=false --no-env-pull
```

Don't connect it to Preview or Development: previews get their own branch (step 2),
and local dev uses yours (step 3).

## 2. Previews' branch

- [x] Branch `preview`, made from `main`.
- [x] Its pooled URL is Preview's `DATABASE_URL`, and its direct URL is Preview's
      `DATABASE_URL_UNPOOLED`. Both are Preview-only Secrets.

`vercel env ls | grep DATABASE_URL` should show one Production row (Config) and one
Preview row (Secret) for each variable. To redo the Preview rows with the Neon CLI
(`npx neonctl auth` first), without showing the URLs:

```sh
P=icy-morning-48879631
npx neonctl connection-string preview --project-id $P --pooled | tr -d '\n' \
  | vercel env add DATABASE_URL preview --sensitive --yes
npx neonctl connection-string preview --project-id $P | tr -d '\n' \
  | vercel env add DATABASE_URL_UNPOOLED preview --sensitive --yes
```

## 3. Your dev branch

- [x] `dev-cookie`, made from `main`, is in Jonathan's `.env.local`.
- [ ] Anyone else: make `dev-<your name>` from `main` (to start with production's data)
      or `preview`, in the Neon console or with
      `npx neonctl branches create --project-id icy-morning-48879631 --name dev-<name> --parent main`.
      Then put its URLs in `.env.local`:

  ```sh
  DATABASE_URL=postgresql://…-pooler…/neondb?sslmode=require
  DATABASE_URL_UNPOOLED=postgresql://…/neondb?sslmode=require
  ```

  Astro dev reads `.env.development.local` before `.env.local`. If you keep one, put
  the same lines there or leave them out of it.

- [ ] Run `npm run db:migrate`. It should print "No migrations yet; skipping." (before
      phase 1) or "Migrations are up to date."
- [ ] Optional: run `npm run db:studio` to browse your branch's tables.

To start over, reset the branch from its parent in the Neon console.

## Everyday commands

| Command               | What it does                                                            |
| --------------------- | ----------------------------------------------------------------------- |
| `npm run db:generate` | Writes a migration in `drizzle/` from changes to `src/lib/db/schema.ts` |
| `npm run db:migrate`  | Applies committed migrations to the database in `.env.local`            |
| `npm run db:studio`   | Opens Drizzle Studio on the database in `.env.local`                    |

Review every generated migration before committing it. Never use `drizzle-kit push`.

Tests never use Neon. `tests/helpers/test-db.ts` makes an in-memory PGlite database
and applies the same migrations.

## Copying Redis records (backfill)

Each phase moves a group of records out of Redis (PRD 022, R6):

- `logs`: event edits, late RSVP changes and photo uploads (phase 1).
- `discord-links`: Discord account links and series subscriptions (phase 2).
- `discord-threads`: Discord thread records, multi-day pointers and the calendar board
  record (phase 3). The site copies these from Redis as it reads them, so this group
  is safe before its backfill runs.

The examples use `logs`; any group works the same way.

```sh
npm run backfill:neon -- --group logs                  # dry run: reads and checks only
npm run backfill:neon -- --group logs --apply          # copies; safe to repeat
npm run backfill:neon -- --group logs --delete-redis   # copies, then deletes copied keys
```

It prints a table per Neon table: read, inserted, already there, and skipped (with the
reason). A key is deleted only when every entry in it is in Neon, and only after you
type `DELETE`.

By default it uses `.env.local`. To copy into production, pull production's variables
to a file and pass it. Its values win over `.env.local`:

```sh
vercel env pull .env.backfill.local --environment=production --yes
npm run backfill:neon -- --group logs --apply --env-file .env.backfill.local
rm .env.backfill.local
```

Preview's database URL is a Secret and doesn't pull. To fill the `preview` branch, set
`DATABASE_URL` for that one command from the Neon CLI:

```sh
DATABASE_URL="$(npx neonctl connection-string preview --project-id icy-morning-48879631 --pooled)" \
  npm run backfill:neon -- --group logs --apply
```

Cutover for each group:

1. Merge, so the code writes only to Neon.
2. Run `--apply` against production straight after the deploy.
3. Run it again an hour later. It should insert nothing.
4. After a week with no problems, run `--delete-redis`.

## Troubleshooting

- **The build fails at `db:migrate`.** Read the migration error in the build log. The
  usual causes are a migration that isn't additive, or a preview build pointed at
  production's URL (step 2).
- **"No DATABASE_URL; skipping migrations." on Vercel.** The variable isn't set for that
  environment. Check `vercel env ls`.
- **A feature logs `[db] Neon … failed`.** The site carried on without the record. Check
  that the URL is right and that the Neon project isn't suspended. On the free plan,
  compute wakes on the first query, which can take a moment.
