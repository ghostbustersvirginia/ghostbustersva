# Event Photos Setup (PRD 021)

Members upload event photos to one club album in calendar-automation@'s Google Photos
library. This checklist sets up Google's side, gets the credentials the site needs, and
checks them with the phase 0 probe.

The repo is public. Keep the client secret, refresh token and album ID in `.env.local` and
Vercel only. In `.env.example`, leave the photos variables empty.

## Why it's set up this way

- **A real account signs in once.** The Photos Library API acts for a signed-in user.
  It doesn't accept the site's service account, domain-wide delegation or Vercel OIDC.
  calendar-automation@ authorizes the app once, and the site keeps the refresh token.
- **The app creates the album.** Since April 2025, an app can add photos only to albums
  it created. An album made by hand in the Photos app won't take uploads, even with its
  ID. The setup script creates the album through the API.
- **Upload-only access.** The only scope is `photoslibrary.appendonly`: upload photos and
  create albums. It can't read, change or delete anything in the library.

## 1. Turn on Google Photos for the account

- [ ] In the Google Admin console: **Apps → Additional Google services → Google Photos**.
      Turn the service **on** for calendar-automation@, either for its organizational unit
      or for a group it belongs to.
- [ ] Sign in to [photos.google.com](https://photos.google.com) once as
      calendar-automation@ to check that it opens.

## 2. Create the OAuth client

In the [Google Cloud console](https://console.cloud.google.com), in the GBVA project (the
same one as the calendar's service account):

- [ ] **APIs & Services → Library**: enable the **Photos Library API**.
- [ ] **Google Auth Platform → Branding/Audience** (the OAuth consent screen): set the user
      type to **Internal**. With Internal, the scope needs no Google verification, and the
      refresh token doesn't expire after 7 days, as it would for an External app in testing.
- [ ] **Google Auth Platform → Data access**: add the scope
      `https://www.googleapis.com/auth/photoslibrary.appendonly`.
- [ ] **Google Auth Platform → Clients → Create client**: application type **Desktop
      app**, name `GBVA photo uploads`. Copy its client ID and secret.

The site's sign-in client (`GOOGLE_OAUTH_CLIENT_ID`) is a separate web client. Don't reuse
it here.

## 3. Authorize and create the album

- [ ] Add the client to `.env.local`:

  ```bash
  GOOGLE_PHOTOS_CLIENT_ID=<client ID>
  GOOGLE_PHOTOS_CLIENT_SECRET=<client secret>
  ```

- [ ] In your own terminal (not an agent's), run:

  ```bash
  npm run setup:photos -- --create-album "GBVA Event Photos"
  ```

  A browser opens. Sign in as **calendar-automation@ghostbustersva.com** and allow access.
  If you're signed in to several Google accounts, check which one you choose.

- [ ] The script prints two lines. Add both to `.env.local`:

  ```bash
  GOOGLE_PHOTOS_REFRESH_TOKEN=<printed token>
  GOOGLE_PHOTOS_ALBUM_ID=<printed album ID>
  ```

To sign in again later, for example after revoking access, remove
`GOOGLE_PHOTOS_REFRESH_TOKEN` from `.env.local` and run `npm run setup:photos`. Without
`--create-album`, it doesn't make a new album. With a refresh token already set,
`--create-album` makes an album without signing in again.

## 4. Run the phase 0 probe

- [ ] If `.env.local` uses Vercel OIDC, refresh it first: `npm run oidc:refresh`. Only the
      service-account checks (P7, P8) need it; without it they're marked skipped.
- [ ] Run `npm run probe:photos` in your own terminal.

The probe uploads to its own album, `GBVA photo upload probe <date> (delete me)`, never to
`GOOGLE_PHOTOS_ALBUM_ID`. To reuse one probe album across runs, set
`PHOTOS_PROBE_ALBUM_ID` to the ID it prints.

| Check | What it checks                                                     | Expected        |
| ----- | ------------------------------------------------------------------ | --------------- |
| P1    | The refresh token gives a token with only the appendonly scope     | ✔               |
| P2    | Google allows the browser preflight from localhost and the site    | ✔               |
| P3    | An upload sent with a browser `Origin` returns a readable token    | ✔ (blocks if ✖) |
| P4    | `batchCreate` adds the photo to the album with its description     | ✔               |
| P5    | A HEIC photo is accepted                                           | ✔               |
| P6    | A 20 MB JPEG is accepted in one upload                             | ✔               |
| P7    | The service account, as itself, is refused                         | ✔ (refused)     |
| P8    | The service account, delegated as calendar-automation@, is refused | ✔ (refused)     |
| P9    | You see the photos and the description in Google Photos            | your answer     |

- [ ] Paste the printed table into PRD 021 under **Probe results**.
- [ ] If P3 fails, stop: browsers can't upload directly, and PRD 021 needs a new decision
      before anything is built.
- [ ] P8 is only conclusive if domain-wide delegation was allowed the Photos scope. A
      refusal there with the scope not added just means it wasn't tried. That's fine,
      since the refresh token is the plan.
- [ ] Afterwards, as calendar-automation@ in Google Photos, delete the probe photos and
      the probe album. The API can't delete them.

## 5. Add the variables to Vercel

- [ ] Vercel → Project → Settings → **Environment Variables**, for Production and Preview:

  | Variable                      | Value                 | Sensitive |
  | ----------------------------- | --------------------- | --------- |
  | `GOOGLE_PHOTOS_CLIENT_ID`     | from step 2           | no        |
  | `GOOGLE_PHOTOS_CLIENT_SECRET` | from step 2           | yes       |
  | `GOOGLE_PHOTOS_REFRESH_TOKEN` | from step 3           | yes       |
  | `GOOGLE_PHOTOS_ALBUM_ID`      | from step 3           | no        |
  | `GOOGLE_PHOTOS_ALBUM_URL`     | optional, from step 6 | no        |

Without these, the site hides the **Upload photos** link and the calendar works as before.

## 6. Optional: share the album

The API can't share albums, so organizers' links to photos (the upload log) open only for
calendar-automation@ and people the album is shared with.

- [ ] As calendar-automation@ in Google Photos, open the album → **Share** → create a link
      or add the officers.
- [ ] To show a **View album** link after uploads, set `GOOGLE_PHOTOS_ALBUM_URL` to the
      share link in Vercel.

## Troubleshooting

- **`access_denied` or "app is restricted to users within its organization"**: you signed
  in with an account outside ghostbustersva.com. Sign in as calendar-automation@.
- **"Google Photos is not enabled" or 403 on upload**: step 1 isn't done, or hasn't taken
  effect yet. Admin changes can take a while to reach the account.
- **"Photos Library API has not been used in project … or it is disabled"**: enable it
  (step 2) in the project that owns the OAuth client.
- **`invalid_grant` when refreshing**: the refresh token was revoked, for example from
  the account's security settings, or the password changed. Run step 3 again without
  `--create-album`, and update Vercel.
- **batchCreate says the album isn't writable or wasn't found**: `GOOGLE_PHOTOS_ALBUM_ID`
  is an album the app didn't create. IDs that start with `AF1Qip` come from share links,
  not the API. Create the album with `--create-album`.
