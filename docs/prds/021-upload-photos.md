# PRD 021: Upload Event Photos

**Status:** in-progress (phase 0 done)
**Author:** Jonathan Cook
**Date:** 2026-12-24

## Goal

Signed-in members can upload their photos from an event to the club's shared Google
Photos album, from a link on that event in the member calendar. Each photo's description
names the event and the member who uploaded it, plus anything the member adds. Photo
data goes from the member's browser straight to Google, not through the GBVA server.

## Background

- **Album ownership.** Since the April 2025 Google Photos API changes, an app can add
  photos only to albums the app itself created, and can't read or share albums. Uploading
  and creating albums still work with the `photoslibrary.appendonly` scope. An album made
  by hand in the Photos app can't be used, so setup creates the album through the API (R5).
- **No service accounts.** The Photos Library API acts for a signed-in Google user. It
  doesn't take service accounts, domain-wide delegation or our Vercel OIDC route
  (`google-auth.ts`). calendar-automation@ authorizes the app once, and the server keeps
  that refresh token. Phase 0 confirmed this (P7, P8).
- **Upload flow.** A file is uploaded in two steps. First, `POST /v1/uploads` sends the
  bytes and returns an upload token. Then `mediaItems:batchCreate` turns up to 50 upload
  tokens into photos, each with an album and a description of up to 1,000 characters.
  Upload tokens last a day.
- **Why direct upload.** Vercel Functions accept request bodies up to 4.5 MB. Phone photos
  are often bigger, and sending them through the server costs bandwidth and function time.
- **Browser uploads work.** Google's docs don't mention CORS, but phase 0 showed that
  `photoslibrary.googleapis.com/v1/uploads` allows browser uploads from our origins (P2,
  P3).

## Decisions

| Question     | Decision                                                                |
| ------------ | ----------------------------------------------------------------------- |
| Album owner  | calendar-automation@ghostbustersva.com (Photos enabled in Workspace)    |
| Upload path  | Browser uploads bytes with a short-lived token; server does batchCreate |
| Media        | Photos only, no video                                                   |
| Which events | Events that have started (in progress or past), with no closing date    |
| Upload log   | One Redis list per event, kept with no expiry; organizers can read it   |
| Album        | One club-wide album, `GOOGLE_PHOTOS_ALBUM_ID`, created by the app       |

## Scope

- In: an upload page for one event, a link to it from the member calendar's event dialog,
  a per-event upload log in Redis that organizers can read, a setup script that authorizes
  the account and creates the album, and a phase 0 probe.
- Out: video; one album per event; viewing, editing or deleting photos from the site (the
  app can't read the album); sharing the album through the API (an officer shares it in
  Google Photos by hand); public, non-member uploads.

## Phases

### Phase 0: probe (blocks the rest)

`npm run probe:photos` (`scripts/photos-probe.ts`), after `npm run setup:photos` (R5).
Record the answers in this PRD under **Probe results**. The probe checks CORS the way a
browser does, without one: it sends the preflight, then uploads with an `Origin` header
and checks that the response allows that origin.

1. With the refresh token from R5, mint an appendonly access token and upload one JPEG
   as `http://localhost:4321` and as the production site. **Does Google answer the
   preflight and return an upload token the page can read?**
2. Call `batchCreate` from the server with that token, the album ID and a description.
   **Does the photo show up in the album with the description?**
3. Try the same with a Workspace service account (direct, then delegated). **Expected:
   refused.** If one works, we'd rather use it and drop the refresh token.
4. Upload a HEIC and a 20 MB JPEG. **Are both accepted at full size?**

**If CORS is refused**, stop and revisit. The fallback is a server upload route that takes
the file in chunks under 4.5 MB using Google's resumable upload protocol. It sends photo
data through the server, so it needs a fresh decision, not a silent switch.

### Phase 1: setup and token route (R5, R2)

### Phase 2: upload page, calendar link and upload log (R1, R3, R4, R6)

## Requirements

### R1. Reaching the page

1. The page is `/members/photos?event=<eventId>`. Without `event`, or with an event that
   doesn't exist on the GBVA Events calendar, it says the event wasn't found and links
   back to the member calendar. There's no event picker.
2. It needs a member session, like `/members/calendar`. Signed-out visitors get the same
   sign-in prompt and come back to the same URL afterwards.
3. Uploads are allowed once the event has started: start time ≤ now for timed events, the
   start date ≤ today (America/New_York) for all-day events. For a future event, the page
   says photos open when the event starts. Uploads never close: an event from years ago
   still takes photos.
4. The member calendar's event dialog shows **Upload photos** for started events and
   links to the page. Future events don't show it.
5. If `GOOGLE_PHOTOS_ALBUM_ID` or the photos credentials aren't set, the link is hidden
   and the page says uploads aren't set up, so a missing env var never breaks the
   calendar.

### R2. Upload token route

`POST /api/photos/upload-token` with `{ eventId }`.

1. Needs a member session. Checks the event exists and has started (R1.3), on the server.
2. Returns `{ accessToken, expiresAt }`: a Google access token for calendar-automation@
   with **only** `photoslibrary.appendonly`, minted from the stored refresh token. The
   server caches it until 5 minutes before it expires.
3. Rate limit: 10 requests per member per hour (the Upstash store from `store.ts`).
4. The token never appears in logs, URLs or `localStorage`; the page holds it in memory.

**Accepted risk:** with this token a member could upload to, or create albums in,
calendar-automation@'s Photos library for up to an hour. Appendonly can't read, change or
delete anything. Members are trusted, and the token goes only to signed-in members.

### R3. Choosing photos and the description

1. The member picks photos with a file input (multiple, `accept` = image types) or by
   dropping them on the page. Phones get the camera roll.
2. Accepted: JPEG, PNG, HEIC/HEIF, WebP, GIF, AVIF. Other files are listed as skipped,
   with the reason.
3. Up to 50 photos per batch, and up to 50 MB per photo. Larger files are skipped with
   the reason.
4. Each photo shows a thumbnail (when the browser can render it; HEIC may show a
   placeholder) and can be removed before uploading.
   - Before any photos are chosen, a full-width drop zone holds **Choose photos** and
     the accepted types and limits.
   - Once photos are chosen, that zone moves into the grid as its last tile: **Add
     more** (or **Choose photos** after a finished batch) and how many more fit, such
     as "or drop them here · 48 more, 50 MB each". The tile goes away at 50 photos.
   - The whole grid accepts drops, including onto a photo's card, and shows a dashed
     outline while photos are dragged over it.
5. One optional **note** field, up to 500 characters, applies to the whole batch.
6. The description saved on each photo is:

   ```
   <Event title> — <Mon D, YYYY>
   Uploaded by <member name>
   <the photo's caption, if any>
   <note, if any>
   ```

   The server builds it from the event and the session, not from text the browser sends,
   except the caption and note. It's trimmed to 1,000 characters.

7. Each photo has its own optional **caption**, up to 300 characters, typed on its card
   before uploading. It goes only in that photo's description, ahead of the batch note.
   After the photo is added, the card shows the caption as text.

### R4. Uploading

1. The page gets a token (R2), then uploads each file to `/v1/uploads` from the browser,
   3 at a time, with a progress bar for each photo and for the whole batch.
2. A failed upload retries twice with backoff, then is marked failed and can be retried.
3. When the uploads finish, the page sends the upload tokens and file names to
   `POST /api/photos/create` with `{ eventId, note, items: [{ uploadToken, fileName }] }`.
   That route re-checks the session and the event, builds the descriptions (R3.6), and
   calls `batchCreate` with `albumId = GOOGLE_PHOTOS_ALBUM_ID`.
4. `batchCreate` reports each photo separately. The page shows which photos were added
   and which failed, and offers to retry the failed ones, which re-uploads them.
5. If the token expires during a long batch, the page gets a new one and carries on.
6. Leaving the page during an upload asks the member to confirm.
7. When the batch is done the page says how many photos were added. If
   `GOOGLE_PHOTOS_ALBUM_URL` is set, it links to the shared album.
8. After `batchCreate`, the create route writes the batch to the upload log (R6). A log
   failure is reported to the server console but doesn't fail the upload: the photos are
   already in the album.

### R5. Setup script

`npm run setup:photos` (`scripts/photos-setup.ts`), run once by an officer:

1. Runs Google's installed-app OAuth flow on a loopback port, requesting only
   `photoslibrary.appendonly`, and asks the officer to sign in as calendar-automation@.
2. Prints the refresh token to paste into Vercel as `GOOGLE_PHOTOS_REFRESH_TOKEN`.
3. With `--create-album "<title>"`, creates the album and prints its ID for
   `GOOGLE_PHOTOS_ALBUM_ID`. Without the flag it doesn't create one.

### R6. Upload log

The app can't read the album, so the site keeps its own record of who uploaded what.

1. Each call to `/api/photos/create` that adds at least one photo pushes one entry onto
   the Redis list `photo-uploads:<eventId>`, with no TTL:

   ```json
   {
     "at": "2026-12-25T18:04:11Z",
     "email": "member@example.com",
     "name": "Member Name",
     "note": "Group shot by the Ecto-1",
     "photos": [
       { "fileName": "IMG_1234.HEIC", "mediaItemId": "…", "productUrl": "…", "caption": "Ecto-1" }
     ],
     "failed": 1
   }
   ```

   `mediaItemId` and `productUrl` come from the `batchCreate` result for each photo
   added, and `caption` is there only when the photo had one; failed photos are counted,
   not listed. The organizers' list shows each photo's caption next to its link.

2. The list keeps the newest 500 entries per event (`LPUSH` + `LTRIM`, the pattern in
   `appendEventEdit`). A running total in `photo-uploads-total:<eventId>` (`INCRBY`)
   keeps the count right after trimming. No expiry on either: they last as long as the
   album.
3. Helpers in `store.ts`: `appendPhotoUpload(eventId, entry)` (returns the new total),
   `readPhotoUploadTotal(eventId)` and `readPhotoUploads(eventId)`. Without Redis, appending logs a console error and
   reading returns an empty list, like the event edit log.
4. `GET /api/photos/uploads?event=<eventId>` returns `{ total, albumUrl }` to every
   member, and adds `entries`, newest first, only for organizers (`session.isOrganizer`).
5. On the upload page, every member sees "N photos uploaded so far" (the total).
   Organizers also see an **Uploads** list: when, who, how many, the note, and a link to
   each photo (`productUrl`, which opens for anyone the album is shared with or for
   calendar-automation@).
6. The log holds member emails, so it's never sent to non-organizers, and member-facing
   counts carry no names.

## Environment

| Variable                      | Where  | Notes                                                   |
| ----------------------------- | ------ | ------------------------------------------------------- |
| `GOOGLE_PHOTOS_CLIENT_ID`     | server | OAuth client (Desktop or Web) in the GBVA Cloud project |
| `GOOGLE_PHOTOS_CLIENT_SECRET` | server | secret                                                  |
| `GOOGLE_PHOTOS_REFRESH_TOKEN` | server | secret, from R5                                         |
| `GOOGLE_PHOTOS_ALBUM_ID`      | server | from R5 `--create-album`                                |
| `GOOGLE_PHOTOS_ALBUM_URL`     | server | optional; the album's share link, added by hand         |

Add them to `memberEnv` in `env.ts`, read at request time like the others.

## Setup

- Google Cloud: enable the **Photos Library API**. Create an OAuth client and set the
  consent screen to **Internal**, so the appendonly scope needs no Google verification
  and the refresh token doesn't expire after 7 days, as it would for an External app in
  testing.
- Workspace admin: turn on **Google Photos** for calendar-automation@ (Apps → Additional
  Google services).
- Run `npm run setup:photos -- --create-album "GBVA Event Photos"` and store the outputs.
- Optional: in Google Photos, as calendar-automation@, share the album and set
  `GOOGLE_PHOTOS_ALBUM_URL`.
- Full checklist: `docs/PHOTOS_SETUP.md`.

## Acceptance Criteria

- [x] Phase 0 results are recorded, and browser upload works.
- [ ] A started event's dialog shows **Upload photos**; a future event's doesn't.
- [ ] `/members/photos` without an event, or with an unknown event, shows "event not
      found"; signed out, it asks the member to sign in.
- [ ] A member uploads 3 photos with a note. They appear in the album with the event,
      date, member name and note in each description.
- [ ] Watching the browser's network panel, photo bytes go only to
      `photoslibrary.googleapis.com`; requests to our server are small JSON.
- [ ] A 20 MB photo and a HEIC photo upload.
- [ ] A non-image file and a 60 MB file are skipped with reasons.
- [ ] Turning off the network mid-batch marks photos failed, and retrying finishes them.
- [ ] The upload token route refuses signed-out requests and future events, and
      rate-limits.
- [ ] With the photos env vars unset, the calendar works and shows no upload link.
- [ ] A batch with a note adds one entry to `photo-uploads:<eventId>` with no TTL
      (`TTL` returns -1), listing each added photo.
- [ ] An organizer sees the Uploads list on the page; a non-organizer sees only the count,
      and `GET /api/photos/uploads` returns no `entries` for them.
- [ ] An event from last year still takes uploads.

## Implementation notes

- `src/lib/member-calendar/photos.ts`: rules shared by browser and server: accepted
  types, limits, `photosOpen` (R1.3), `photoDescription` (R3.6), request and response
  types.
- `src/lib/member-calendar/server/google-photos.ts`: refresh-token exchange and cache
  (refuses any scope beyond appendonly), `checkUploadEvent`, `createAlbumPhotos`
  (batchCreate).
- `src/pages/api/photos/upload-token.ts` (R2), `create.ts` (R4.3, R6.1),
  `uploads.ts` (R6.4).
- `store.ts`: `appendPhotoUpload`, `readPhotoUploadTotal`, `readPhotoUploads` (R6).
- `src/pages/members/photos.astro` with `src/components/MemberPhotos/`:
  `PhotoUploadApp` (sign-in, event lookup, R1), `PhotoUploader` (R3, R4), `UploadLog`
  (R6.5), `upload-engine.ts` (token refresh, retries, 3 at a time; XHR for progress).
- The session response has `photos` (`memberEnv.photosEnabled()`); the event dialog shows
  **Upload photos** next to its links for started events (R1.4, R1.5).
- Tests: `tests/member-photos-*.test.ts`, `tests/member-calendar-photos.test.ts`,
  `tests/api-photos-*.test.ts`.
- **Discord thread links** (added after the PRD): while photos are set up, each event
  thread links the upload page in two ways.
  - **In the summary** (the thread's first message), a `📸 Share your photos:` line under
    the calendar link, for one-off events and multi-day events (the day in progress, or
    the next). Series summaries have none: they list only upcoming dates. The line is the
    first thing dropped when the message is too long.
  - **After each event**, `discord-photo-prompts.ts`, run by the daily
    `/api/cron/discord-calendar` cron (10:00 UTC, early morning Eastern): every event,
    series date or day that ended in the last 26 hours and has a thread gets one message
    thanking members and linking that date's upload page. A Redis marker per event, kept
    14 days, stops a second post; a failed post clears it, so the next run tries again.
  - **Existing threads** get the line from `discord-summary-upgrade.ts`: the same daily
    cron refreshes every thread's summary once per `SUMMARY_FORMAT`, in key order within a
    150-second budget, keeping its place in Redis so a long list carries on at the next
    run. It waits until photos are set up, so it never records the format as done without
    the line. Archived threads are left alone, as with any refresh. Bump `SUMMARY_FORMAT`
    when the summary's text changes for existing threads.
  - Tests: `tests/member-calendar-discord-photos.test.ts`,
    `tests/member-calendar-discord-summary-upgrade.test.ts`.

## Probe results

Run on 2026-12-25 with `npm run probe:photos`, as calendar-automation@, twice; the results
matched. **Browser upload works, so phase 1 can start with no change to the plan.**

| Check | Question                                                       | Result                                                                                 |
| ----- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| P1    | Refresh token gives an appendonly-only token?                  | ✔ only `photoslibrary.appendonly`; lasts 60 min                                        |
| P2    | Preflight from `http://localhost:4321` allowed?                | ✔ 200, allow-origin echoes the origin                                                  |
| P2    | Preflight from `https://gbva-site.vercel.app` allowed?         | ✔ 200, allow-origin echoes the origin                                                  |
| P3    | Upload with an `Origin` header returns a token + allow-origin? | ✔ 200, allow-origin `http://localhost:4321`                                            |
| P4    | `batchCreate` adds it to the album with the description?       | ✔ created, description intact (including non-ASCII)                                    |
| P5    | HEIC accepted?                                                 | ✔ 220 KB, created                                                                      |
| P6    | 20 MB JPEG accepted in one raw upload?                         | ✔ created, 9–10 s                                                                      |
| P7    | Service account (as itself) refused?                           | ✔ bytes accepted, but `batchCreate` refused: 403 "Service accounts are not supported." |
| P8    | Service account (delegated as calendar-automation@) refused?   | ✔ refused at token exchange (401); Photos scope not in delegation                      |
| P9    | Photos and description visible in Google Photos?               | ✔ yes                                                                                  |

Notes:

- **P7:** the first runs reported "upload worked" because the probe only sent the bytes.
  `/v1/uploads` takes bytes from any valid token; creating the photo is what Google
  refuses. A follow-up run of `batchCreate` with the service account's token returned
  403 "Service accounts are not supported.", and the probe now checks that step.
- **P8:** this is inconclusive only in theory, since the Photos scope wasn't added to
  domain-wide delegation. P7's error and Google's docs both say service accounts aren't
  supported, so the refresh token stays the plan.
- **P6:** a 20 MB raw upload took about 10 s on a home connection. The page should show
  progress for each photo (R4.1). Resumable uploads aren't needed at the 50 MB cap.
- **P9:** in the first run, the Photos app hung when signing in as calendar-automation@;
  in the second run, the photos and description were visible.
- The probe album and photos stay in calendar-automation@'s library; delete them by hand.
