# Event Edit Testing (PRD 018, Phase 0)

Before the site lets editors change events, this test confirms how Google Calendar and
Drive behave when the site edits an event as `calendar-automation@`. It runs against the
**test calendar** from PRD 012, never the real GBVA Events calendar.

The script, `scripts/event-edit-probe.ts`, uses the site's own Google credentials. Most
checks are automatic and print ✔ or ✖. The few that need someone to look at an inbox or a
calendar pause and ask what you saw. At the end it prints a results table to copy into
PRD 018's "Phase 0 results".

## 1. Google Admin console

You need a Workspace super admin account.

- [ ] **Open delegation:** [admin.google.com](https://admin.google.com) → Security → Access
      and data control → API controls → **Manage Domain Wide Delegation**.
- [ ] **Find the site's client.** Clients are listed by numeric Client ID. The site's is
      the **Unique ID** of the `gbva-calendar-proxy` service account: Google Cloud console
      → `gbva-site` project → IAM & Admin → Service accounts → `gbva-calendar-proxy`.
- [ ] **Add the scope.** Hover over the client's row → **Edit**, and add this to the end of
      the existing list, after a comma:

  ```
  https://www.googleapis.com/auth/drive.file
  ```

  Saving replaces the whole list, so **keep every scope that's already there**. Removing
  one breaks whatever uses it (`calendar.events` for RSVPs, `spreadsheets` for access
  requests). Click **Authorize**.

- [ ] Changes usually apply within a few minutes, sometimes longer. If check 6 fails with
      `unauthorized_client` or a 403, wait and run the probe again.

Nothing changes in Google Cloud: the Drive API is already enabled, because the image proxy
uses it.

## 2. The image folder

This is the shared GBVA folder organizers already attach event images from (PRD 009).

- [ ] Give `calendar-automation@ghostbustersva.com` **Contributor** access (if the folder
      is in a shared drive) or **Editor** access (if it's in someone's My Drive).
- [ ] Leave the service account's **Viewer** access as it is. The image proxy reads
      uploads through it.
- [ ] Copy the folder's ID: the last part of its URL,
      `https://drive.google.com/drive/folders/<ID>`.

## 3. Test accounts

The probe reuses the PRD 012 setup (`docs/CALENDAR_INVITE_TESTING.md`): the test calendar,
`INVITE_PROBE_ACCOUNTS` and `INVITE_PROBE_BYSTANDER`. It uses the first two accounts:

| Account                    | Role in the probe                                                    |
| -------------------------- | -------------------------------------------------------------------- |
| `INVITE_PROBE_ACCOUNTS` #1 | Gets an invitation and **answers Yes in Google** when the probe asks |
| `INVITE_PROBE_ACCOUNTS` #2 | Maybe, set by the API, as site RSVPs are                             |
| `INVITE_PROBE_BYSTANDER`   | Yes, set by the API; watched for unexpected emails                   |

Have the first account signed in somewhere, so you can answer its invitation during the
run.

## 4. Configure and run

Add to `.env.local`:

```bash
EVENT_IMAGES_FOLDER_ID=<the image folder ID>
# Optional: a separate folder for the test, and your own test image (JPEG or PNG)
# EVENT_EDIT_PROBE_FOLDER_ID=<folder ID>
# EVENT_EDIT_PROBE_IMAGE=/path/to/image.jpg
```

`.env.local` also needs the site's usual Google settings, including
`GOOGLE_ACCESS_MODE=delegated`. If it uses Vercel OIDC rather than a key, the token lasts
about 12 hours, and the probe stops if it has less than 30 minutes left. Refresh it with
this, which replaces only the `VERCEL_OIDC_TOKEN` line. (`vercel env pull .env.local`
would replace the whole file, including the settings above.)

```bash
vercel env pull .vercel/.env.oidc --yes && sed -i '' '/^VERCEL_OIDC_TOKEN=/d' .env.local && { [ -z "$(tail -c1 .env.local)" ] || echo >> .env.local; } && grep '^VERCEL_OIDC_TOKEN=' .vercel/.env.oidc >> .env.local && rm .vercel/.env.oidc
```

Then run:

```bash
npm run probe:event-edit
```

## 5. What it checks

| Check | What                                                                   | How       |
| ----- | ---------------------------------------------------------------------- | --------- |
| 1     | Moving an event's time clears every response (Google does this)        | Automatic |
| 1b    | A second silent save puts every response back                          | Automatic |
| 2     | Nobody gets an email about the time change or the restore              | You look  |
| 3     | The guest who answered in Google still sees Yes, at the new time       | You look  |
| 4     | Title, location and description edits leave guests and responses alone | Automatic |
| 5     | A PATCH with an out-of-date ETag is refused with 412                   | Automatic |
| 6     | `calendar-automation@` can upload into the image folder                | Automatic |
| 6b    | The upload can be made viewable by anyone with the link                | Automatic |
| 7     | The upload becomes the hero, with an existing attachment kept after it | Automatic |
| 8     | Attaching leaves responses alone                                       | Automatic |
| 9     | The service account can read the upload, as the image proxy does       | Automatic |
| 9b    | Guests see both attachments in Google Calendar, and can open the image | You look  |
| 10    | Removing the hero keeps the other attachment                           | Automatic |
| 11    | A series location change replaces every week's, even one with its own  | Automatic |
| 12    | That overridden week still takes the series' new title                 | Automatic |
| 13    | `calendar-automation@` can trash the files it uploaded (at cleanup)    | Automatic |

Checks 1b and 3 are the gate: if the restore doesn't bring back every response, including
the Yes given in Google, time editing doesn't ship (PRD 018, R5.2). Answer the invitation
as the first test account when the probe asks, or 1b can't test a Google-made response.
Checks 11 and 12 record what a series save does to weeks with their own values: Google
replaces the changed field on every week (PRD 018, R4.6). If check 11 ever fails, Google
has changed this, and the dialog's warning (R3.7) needs another look.

## 6. Troubleshooting

- **403 on upload (check 6):** the `drive.file` scope isn't in the delegation client yet,
  or `calendar-automation@` can't add files to the folder.
- **`unauthorized_client` from the token exchange:** the scope list in the Admin console
  doesn't include every scope the script asks for. Check for typos and wait a few minutes.
- **Check 9 fails with 404:** the service account can't see the folder. Check its Viewer
  share (PRD 009 setup).
- **Check 6b fails with 403:** the shared drive, or the Admin console's Drive sharing
  settings, don't allow sharing outside the organization. Guests then can't open
  uploaded images in Google Calendar (PRD 018, R4.8).
- **Files can't be deleted:** in a shared drive a Contributor can trash files but not
  delete them, and Drive answers the delete with 404. The probe trashes them; the shared
  drive's trash empties itself after 30 days.
- **Leftovers:** if you skip cleanup, test events and files contain `[PRD 018 test]` in
  their names.
