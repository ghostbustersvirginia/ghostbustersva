# PRD 018: Edit Events on the Member Calendar

**Status:** in-progress (code complete; a hands-on pass is open, see Phase 6)
**Author:** Jonathan Cook
**Date:** 2026-12-18

## Goal

Officers, or another group set in an environment variable, can edit events from the member
calendar's event dialog. Later they'll be able to create events there too.

Edits keep every RSVP. Saving sends no email unless the editor asks for one with a
separate button.

Editors can change the date, time, title, location and description, and add, replace or
remove the hero image.

## Background

- The event dialog (`EventDialog.tsx`) shows one event from the GBVA Events calendar,
  normalized by `normalizeEvent` (PRD 008). Today it's read-only apart from RSVPs.
- The site already writes to Google as `calendar-automation@` (domain-wide delegation,
  `calendar.events` scope): RSVPs PATCH `attendees` only, and the Discord thread link
  PATCHes `extendedProperties.private` only (PRD 010). Both use `If-Match` and
  `sendUpdates=none`.
- Titles carry a chapter prefix and an optional `Interest - ` prefix
  (`Interest - Central - Trunk or Treat`). The UI shows them as chips and a bare title
  (`parseEventTitle`). Days of a multi-day event end in a day suffix such as `(Saturday)`
  (PRD 017).
- Descriptions are HTML from Google's editor, sanitized with an allowlist for display
  (`sanitizeDescription`). Map links and Apollo links can live in the description
  (PRD 009, PRD 015).
- The hero image is the first PNG/JPEG attachment. Organizers attach it from a shared GBVA
  Drive folder that the service account can read (as itself, no delegation). The image
  proxy resizes and caches it in Vercel Blob, keyed by file ID and modified time
  (PRD 009).
- `isOrganizer` comes from `GBVA_ORGANIZERS_GROUP` (default `officers@`). It's checked at
  sign-in and at each membership re-check, and stored in the session cookie.
- When an event's title, time or place changes in Google, the webhook sync posts a notice
  in its Discord thread (PRD 014, R5). Members who RSVP'd see "Changed since you RSVP'd"
  in the dialog (PRD 008, R6).

## Scope

### Included

- An Edit button in the event dialog for members of the editors group.
- Editing the title (chapter, Interest flag, title text), date and time (including all-day),
  location, description (light rich text) and hero image, in place in the dialog.
- For recurring events: saving to this occurrence, or to the whole series for everything
  except date and time.
- A plain Save, and a "Save and notify" button that emails the people going.
- Conflict detection when someone else changed the same field while the editor was editing.
- An audit record of who changed what.

### Excluded

- Creating events (a later PRD). This one shapes the editor and endpoint so they can be
  reused (R9).
- Deleting or cancelling events.
- "This and following" edits to a series, and changing a series' recurrence rule.
- Changing the guest list or anyone's RSVP.
- Attachments other than the hero image, colors, reminders, video calls.
- Undoing a saved edit. Cancel only discards unsaved changes.

## Requirements

### R1. Who can edit

1. `GBVA_EVENT_EDITORS_GROUP` names the editors group. It defaults to
   `GBVA_ORGANIZERS_GROUP` (`officers@`). Nested groups count, as for membership.
2. Membership in it is checked with the other group checks: at sign-in and at each
   membership re-check (`MEMBERSHIP_TTL_MINUTES`). It's stored in the session as
   `canEditEvents` and returned in the member `SessionState`.
3. A cookie from before this change has no editor flag. It's treated as due for a re-check,
   so editors get the button on their next request, without signing in again.
4. The save endpoint (R4) re-checks the editors group live on every save, and doesn't rely
   on the cookie. Someone removed from the group can't save, even with the dialog open.
5. Only events the site can write get the Edit button: their organizer must be the GBVA
   Events calendar (the same test as `rsvpAvailability`). For other events the button is
   replaced by a note: "Created on a personal calendar. Edit it in Google Calendar."
6. Past events can be edited, for fixing typos or adding a photo afterwards.

### R2. What can be edited

| Field       | Control                                                             | Notes                                                                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chapter     | Select: General, then each chapter                                  | Replaces the chapter chip.                                                                                                                                                                                                                                          |
| Interest    | Checkbox "Gauging interest"                                         | Replaces the Interest chip.                                                                                                                                                                                                                                         |
| Title       | Text input, in the title's place and type style                     | Required, at most 200 characters. A day suffix such as `(Saturday)` is just part of the text.                                                                                                                                                                       |
| Date & time | All-day checkbox; start date and time; end date and time            | Eastern time. End must be after start. An all-day end date is shown inclusive and saved exclusive, as Google expects.                                                                                                                                               |
| Location    | Text input, with Places autocomplete when the Maps key is available | May be empty. Free text is fine (venue names, "Discord").                                                                                                                                                                                                           |
| Description | Rich text in place, with a small toolbar                            | Bold, italic, link, bulleted list and numbered list. Saved through the display allowlist (`sanitizeDescription`). Formatting outside the allowlist is dropped, and the editor says so the first time it happens. Links (map, Apollo, Discord) are kept as they are. |
| Hero image  | Image dialog (R3.6)                                                 | Add, replace, or remove.                                                                                                                                                                                                                                            |

1. The saved title is built as `[Interest - ]<chapter prefix> - <title>`. If the chapter
   hasn't changed, the event's own prefix text is kept (`RVA - …` stays `RVA - …`). A new
   chapter uses the chapter's label. General has no prefix.
2. Editing the title text never changes the prefixes, and the prefix controls never change
   the title text.

### R3. Edit mode in the dialog

1. Editors see an **Edit** button (pencil icon and "Edit") in the dialog header, next to the
   close button.
2. Clicking it switches the dialog to edit mode, in place:
   - the chips become the chapter select and the Interest checkbox;
   - the title becomes a text input in the same place and type style;
   - the date line becomes the date and time controls;
   - the location section becomes the location input;
   - the description becomes editable where it is, with its toolbar above it. An event
     with no description shows an empty "Add a description" area;
   - the image gets a **Change image** button over it, or an **Add image** placeholder where
     it would be. Either opens the image dialog.
3. In edit mode, the header's Edit button is replaced by **Cancel**, **Save** and
   **Save and notify** (R6). Save is disabled until something has changed.
4. The RSVP and "Who's going" sections stay visible but inactive. RSVP buttons are
   disabled, so an RSVP can't race the save.
5. Controls are real form elements (`input`, `select`, `textarea`), styled to sit where the
   text was, each with a label (visually hidden where the layout makes it obvious). Only the
   description uses `contenteditable`, and it has `role="textbox"`, `aria-multiline` and a
   label. Entering edit mode focuses the title input; leaving it focuses the Edit button.
6. **Image dialog:** a nested `<dialog>` with the current image (or none), a **Choose
   image** button and drop zone (PNG or JPEG), a preview of the new choice, **Remove
   image**, and **Done** and **Cancel**. Choices are kept with the other edits until Save.
   Nothing is uploaded until then.
7. **Recurring events:** when the open event is an occurrence of a series, Save first asks
   which events to change: **This event** or **All events in the series**. "All events" is
   disabled, with a short reason, when the date or time changed. When some occurrences
   have their own value for a changed field, "All events" says so: "2 weeks have their
   own location. Saving to all events replaces it." (R4.6).
8. **Unsaved changes:** Cancel, Escape, the close button and a backdrop click all ask
   "Discard your changes?" inside the dialog, with **Keep editing** and **Discard**.
   This is an inline prompt, never `window.confirm`. With no changes they act at once.
9. **Saving:** the buttons show "Saving…", and errors appear in the dialog's live region.
   On success the dialog leaves edit mode and shows the saved event, with "Saved." or
   "Saved. Emailed 12 people." The calendar behind updates without a full reload. After a
   series save it reloads the visible range.
10. Motion respects `prefers-reduced-motion`.

### R4. Saving

`POST /api/calendar/event-edit`, as `multipart/form-data`: one `edit` JSON part and an
optional `image` file part.

1. **Checks:** an `Origin` check, `requireMember`, a live editors-group check (R1.4), and a
   rate limit of 30 saves an hour per editor.
2. **Body:** `eventId`, `scope` (`single` or `series`), `notify` (boolean), and `changes`.
   Each changed field carries `from`, the value the editor started with, and `to`. Fields
   that didn't change aren't sent. `image` is `{ action: "set" }` with the file part, or
   `{ action: "remove" }`.
3. **Validation:** the title isn't empty and has at most 200 characters; times parse, and
   end is after start; `series` never includes date or time; the event (or, for `series`,
   its master) has the GBVA calendar as organizer.
4. **Conflicts:** the server reads the event fresh from Google. If a changed field's current
   value isn't its `from`, it returns `409 edit_conflict` with the current event and the
   names of the fields in conflict, and changes nothing. The dialog then shows "Someone
   else changed the time while you were editing. Your other changes are kept; check the
   time and save again." It updates those fields to Google's values and keeps the
   editor's other changes.
5. **Write:** one `PATCH` with only the changed fields, `If-Match` on the fresh ETag,
   `sendUpdates=none`, and `supportsAttachments=true` when the image changed. It doesn't
   send `attendees`. If the ETag no longer matches (often just an RSVP landing), it
   re-reads, re-runs the conflict check, and retries, up to 3 times. When the date or time
   changed, a second `PATCH` puts back the responses Google cleared (R5.2).
6. **Scope:** `single` patches the event (an occurrence or a one-off). `series` patches
   the series master. Google then gives every occurrence the master's new value for each
   changed field, replacing values occurrences had of their own (phase 0, check 11). Fields
   that weren't changed keep their own values. That's what Google Calendar's own "All
   events" does, so the site does the same, and warns first (R3.7). The dialog learns
   which occurrences have their own values from the event's instances, read when the
   series choice opens.
7. **Description:** sanitized with the display allowlist before saving, so what's saved
   is exactly what members see.
8. **Image, set:**
   - The browser shrinks images larger than 2400 px on the long edge or 4 MB, and
     re-encodes them as JPEG, before upload. The server takes at most 4 MB, under
     Vercel's 4.5 MB body limit.
   - The server checks the PNG or JPEG magic bytes, not just the declared type.
   - It uploads the file into the event image folder (`EVENT_IMAGES_FOLDER_ID`) as
     `calendar-automation@`, with the `drive.file` scope. The name is
     `YYYY-MM-DD <title>.jpg`. The folder is the one the service account already reads, so
     the image proxy needs no change.
   - It makes the upload viewable by anyone with the link (`type: anyone`, `reader`,
     not discoverable). Guests sign in with personal accounts that the folder isn't
     shared with, and attaching a file to an event doesn't share it, so without this
     they see the attachment in Google Calendar but can't open it (phase 0, check 9b).
     Only images the site uploads are shared; the folder and other files stay private.
     If sharing fails, the save still goes ahead and the result says guests can't open
     the image in Google.
   - The new image becomes the first attachment. Other attachments (PDFs, flyers) are
     kept in order. The previous hero is removed from the event; its Drive file is left
     alone.
   - If the PATCH fails, the uploaded file is trashed (best effort). In a shared drive
     `calendar-automation@` is a Contributor, which can trash files but not delete them.
9. **Image, remove:** the hero attachment is removed from the event, and other attachments
   are kept. The Drive file is left alone.
10. **Response:** the event normalized for the editor (as the RSVP endpoint does), the
    number of occurrences whose own values were replaced (R4.6), and the notify result
    (R6).
11. **The editor's own banner:** if the editor has an RSVP, their stored fingerprint is
    updated, so they don't see "Changed since you RSVP'd" for their own edit. Everyone
    else who RSVP'd does (R5.4).
12. **Audit:** each save appends `{ at, editor, eventId, scope, fields, notified }` to a
    Redis list `event-edits`, capped at the newest 2,000 entries. It records field names
    only, never values. Server logs record the event ID, fields and counts, never the
    editor's email.

### R5. RSVPs are kept

1. Saves never add or remove guests, and never change the event's ID.
2. **Google clears every response when the date or time moves** (phase 0). Moving the
   time raises the event's `sequence`, and Google sets every guest to `needsAction`,
   including answers given in Google and RSVPs the site wrote. Sending `attendees` or the
   old `sequence` in the same `PATCH` doesn't stop it. Title, location, description and
   attachment edits don't raise `sequence` and keep responses. So a save that changes the
   date or time:
   1. keeps the responses it read before the move;
   2. after the move, sends a second `PATCH` with the full `attendees` list from the moved
      event, putting back the old response for each guest now at `needsAction`. A guest
      who answered in between keeps their new answer. It uses `If-Match` on the moved
      event's ETag and `sendUpdates=none`; on 412 it re-reads and tries again, up to 3
      times;
   3. if the restore still fails, the save reports it (the time did move) and logs the
      event ID, so an officer can fix it. The editor sees "The time is saved, but some
      RSVPs couldn't be restored."
3. The move and the restore run inside the sync lock (`withSyncLock`), so the webhook
   sync never sees the cleared responses and doesn't post RSVP changes to Discord or
   record late changes. Attendee snapshots aren't touched.
4. "Changed since you RSVP'd" (PRD 008, R6) still appears for members who RSVP'd, when the
   title, time or place changes. It's shown only in the app, not sent as a notification.
5. Multi-day events (PRD 017): an edited day stays on its thread even if its title or
   date no longer matches its other days (PRD 017, R2.4).

### R6. Notifications

1. **Save** sends no email: `sendUpdates=none`, and the site sends none. Guests' calendars
   still show the new details, because Google updates their copies of the event.
2. **Discord notices stay automatic.** The webhook sync sees the change and posts the usual
   notice in the event's thread (PRD 014, R5; PRD 017, R7), the same as for an edit made
   in Google. A description-only or image-only change posts nothing, as today.
3. **Save and notify** saves, then emails everyone with **Yes or Maybe** on the edited
   event. For a series save, that's everyone with Yes or Maybe on any occurrence in the
   next 60 days. It never emails group addresses (`all-members@`, `officers@`), people who
   said No, or people who haven't answered.
4. The button shows the count, "Save and notify 12", and is disabled with no one going.
5. The email is sent by the site through Resend (`src/lib/email.ts`), one message per
   person, so addresses aren't shared:
   - Subject: "Event updated: {title}".
   - Body: what changed (old → new for title, date and time, and location; "The
     description was updated"; "The image was updated"), then the event's current date,
     time and location, and a link to it on the member calendar (`?event={id}`).
   - Reply-To: `OFFICERS_EMAIL`.
   - Every value is HTML-escaped.
6. A failed email doesn't fail the save. The result counts emails sent and failed, and the
   dialog says "Saved. Emailed 11 people; 1 couldn't be emailed."
7. The privacy policy says members who RSVP Yes or Maybe may get an email when an event
   they're going to changes.

### R7. Other surfaces

1. The calendar, list, search results, hover card and map pick up the saved event from the
   response, without a refetch (R3.9).
2. The `#events-calendar` lists (PRD 016) are refreshed after a save that changes the
   title, date or time, best effort and after the response (`waitUntil`), when the board
   is enabled.
3. Thread summaries and notices are left to the webhook sync (R6.2), which already handles
   Google-side edits.

### R8. Setup

Documented in `docs/GOOGLE_CALENDAR_SETUP.md`.

1. **Env vars:** `GBVA_EVENT_EDITORS_GROUP` (optional, R1.1) and `EVENT_IMAGES_FOLDER_ID`
   (the existing shared image folder's ID). Image editing is hidden when the folder isn't
   set; the other fields still work.
2. **Delegation:** add `https://www.googleapis.com/auth/drive.file` to the domain-wide
   delegation client in the Admin console, next to the calendar, groups and sheets scopes.
3. **Folder access:** `calendar-automation@` gets Contributor (shared drive) or Editor
   access to the image folder. The service account keeps its Viewer access. The shared
   drive must allow sharing files with people outside the organization, for link
   sharing (R4.8); the GBVA drive does today.
4. **Calendar access:** `calendar-automation@` already has "Make changes to events" on GBVA
   Events, because RSVPs need it. Nothing changes.

### R9. Ready for creating events later

1. The editor's draft model, validation and title building live in browser-safe modules
   (`src/lib/member-calendar/event-draft.ts`), not in the dialog, so a "New event" form can
   reuse them.
2. The server's validation and patch building are pure functions, separate from the Google
   calls, so a create endpoint can reuse them.

## Implementation Plan

Each phase is one PR (or one commit on this branch), with `npm run check` passing.

### Phase 0: Setup and probe

- `scripts/event-edit-probe.ts` and `npm run probe:event-edit`, after
  `scripts/calendar-invite-probe.ts`. Run it against a test event on a test calendar
  with two test guests (one Yes, one Maybe):
  1. moves the event's time with `sendUpdates=none`, checks whether responses are kept, and
     that no email arrived (checked by hand). They aren't kept, so it now also puts them
     back with a second save and checks that (R5.2);
  2. changes title, location and description, and checks that attendees and other
     attachments are unchanged;
  3. uploads a JPEG to the folder as `calendar-automation@`, attaches it first, checks that
     the service account can read it (the image proxy's path), then removes it and trashes
     the file;
  4. patches a series master's location, and checks what happens to an occurrence with its
     own location. It's replaced (R4.6).
- R8 setup in the Admin console and Drive; env vars in Vercel and `.env.local`.
- Record the results in a "Phase 0 results" table here, like PRD 013.

**Progress:**

- [x] `scripts/event-edit-probe.ts` and `npm run probe:event-edit`, with the steps and
      checklist in [`docs/EVENT_EDIT_TESTING.md`](../EVENT_EDIT_TESTING.md). It reuses
      PRD 012's test calendar and accounts.
- [x] `env.ts`: `eventEditorsGroup()` and `eventImagesFolderId()`. `google-auth.ts`:
      `SCOPES.driveFile`, delegated as `calendar-automation@`.
- [x] Admin console: `drive.file` added to the delegation client (R8.2).
- [x] Drive: `calendar-automation@` can add files to the image folder (R8.3).
- [x] `EVENT_IMAGES_FOLDER_ID` in `.env.local`, and in Vercel (Development, Preview and
      Production).
- [x] Probe run, and the results recorded below.

### Phase 0 results

Run on 2026-12-19 against "GBVA Events (test)", acting as `calendar-automation@`. Guests:
the responder (answered Yes in Google), the API guest (Maybe, set by the API) and the
bystander (Yes, set by the API).

| Check | Question                                                                   | Result                                                                                                      |
| ----- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1     | Does Google clear responses when the time moves?                           | ✔ Yes: all three went to `needsAction`. Expected; R5.2 restores them.                                       |
| 1b    | After the restore, does every guest have their response from before?       | ✔ Yes: responder Yes, API guest Maybe, bystander Yes.                                                       |
| 2     | Did any guest get an email about the time change or the restore?           | ✔ No.                                                                                                       |
| 3     | Does the responder's calendar show the new time, still as Yes?             | ✔ Yes, without asking again.                                                                                |
| 4     | Do title, location and description edits leave guests and responses alone? | ✔ Yes.                                                                                                      |
| 5     | Is a PATCH with an out-of-date ETag refused with 412?                      | ✔ Yes.                                                                                                      |
| 6     | Can `calendar-automation@` upload into the image folder?                   | ✔ Yes.                                                                                                      |
| 6b    | Can it make the upload viewable by anyone with the link?                   | ✔ Yes.                                                                                                      |
| 7     | Is the upload the hero, with the other attachment kept after it?           | ✔ Yes.                                                                                                      |
| 8     | Does attaching leave responses alone?                                      | ✔ Yes.                                                                                                      |
| 9     | Can the service account read the upload (the image proxy's path)?          | ✔ Yes (JPEG, 169,103 bytes).                                                                                |
| 9b    | Can a guest see the attachments in Google Calendar and open the image?     | ✔ Yes, with link sharing (6b). Before it, guests couldn't open the image.                                   |
| 10    | Does removing the hero keep the other attachment?                          | ✔ Yes.                                                                                                      |
| 11    | Does a series location change skip a week with its own location?           | ✖ No: every week, including the overridden one, got the new location. R4.6 now replaces and warns.          |
| 12    | Does that overridden week still take the series' new title?                | ✔ Yes.                                                                                                      |
| 13    | Can `calendar-automation@` trash the files it uploaded?                    | ✔ Yes. It can't delete them: in the shared drive it's a Contributor (`canDelete: false`; DELETE gives 404). |

Earlier runs and throwaway events (no invitations) found:

- Moving the time, even an hour on the same day, raises `sequence` and clears every
  response. A location change doesn't.
- One `PATCH` can't avoid it: sending `attendees` with their responses, or the old
  `sequence`, still clears them. A second `PATCH` brings them back (R5.2).
- Without link sharing, guests saw the image attachment but couldn't open it (R4.8).

### Phase 1: Editor permission

- `env.ts`: `eventEditorsGroup()`, `eventImagesFolderId()`.
- `http.ts`: `checkMembership` also returns `canEditEvents`. Officers aren't editors
  automatically unless the group says so; with the default group they are.
- `session.ts`: cookie field `d` for `canEditEvents`. A cookie without it is due for a
  re-check (R1.3).
- `api/auth/session.ts` and `types.ts`: `user.canEditEvents` in the member `SessionState`.
- `http.ts`: `requireEventEditor(request)`, a live group check on top of `requireMember`.
- Tests: cookie round trip, legacy cookie forces re-check, default group, live check
  refusal (`tests/member-calendar-auth.test.ts`).

**Done.**

- `checkMembership` returns `canEditEvents`. With the default group it reuses the officer
  lookup; a failed editors lookup counts as "not an editor" and doesn't block sign-in.
- The cookie stores it as `d`. A cookie without `d` decodes with `checkedAt: 0`, so the
  next request re-checks the groups.
- `requireEventEditor` checks the group live. A failed lookup throws, so the save route
  answers 502 rather than trusting the cookie. When the live answer differs from the
  cookie, the cookie is updated (a removed editor also gets 403).
- `memberEnv.groupAddresses()` includes the editors group, so it's never shown as a guest.
- `astro.config.mjs` declares `GBVA_EVENT_EDITORS_GROUP` and `EVENT_IMAGES_FOLDER_ID`;
  `.env.example` and `docs/GOOGLE_CALENDAR_SETUP.md` list them.
- Tests: `tests/member-calendar-editors.test.ts`, and the cookie tests in
  `tests/member-calendar.test.ts`.

### Phase 2: Save endpoint (no image, no notify)

- `src/lib/member-calendar/event-draft.ts` (browser-safe): `EventDraft` type,
  `draftFromEvent`, `buildRawTitle`, `diffDraft` → `changes`, Eastern date/time ⇄ Google
  `start`/`end` (all-day exclusive end), validation messages. Uses `temporal-polyfill`,
  which is already a dependency, for time zones.
- `src/lib/member-calendar/server/event-edit.ts` (pure): `validateEdit`,
  `findConflicts(current, changes)`, `buildEventPatch(current, changes)`,
  `mergeHeroAttachment(attachments, newHero | null)`, `auditEntry`.
- `google-api.ts`: `patchEvent(calendarId, eventId, etag, body, { supportsAttachments })`,
  always `sendUpdates=none`. Leave the existing narrow patchers in place.
- `src/lib/member-calendar/server/event-edit-service.ts`: read → conflict check → patch with
  412 retry (as `rsvp-service.ts` does) → restore responses when the time moved (R5.2),
  with the move and restore inside `withSyncLock` → fingerprint update → audit → normalize.
- `event-edit.ts`: `restoredAttendees(before, moved)`, as the probe does.
- `src/pages/api/calendar/event-edit.ts`: parse `multipart/form-data`, checks (R4.1), map
  errors (`409 edit_conflict`, `403 forbidden`, `404 not_found`, `413 image_too_large`).
- Tests: `tests/member-calendar-event-edit.test.ts` for title building with prefixes and
  aliases, all-day conversions across DST, conflict detection, patch contents (no
  `attendees` in the edit), the restore (only `needsAction` guests, an answer given in
  between kept, 412 retry, failure reported), series validation, and the route's auth and origin checks
  (`tests/api-endpoints.test.ts`).

**Done.**

- `event-draft.ts` (browser-safe): `EventDraft`, `draftFromEvent`, `buildRawTitle` (keeps
  prefixes as written; `chapterPrefixText` in `chapters.ts`), `draftWhen`, `whenFromEvent`,
  `whenToGoogle`, `whenProblem`, `validateDraft` (also catches a title that would parse as
  a chapter or Interest) and `diffDraft`. Times are Eastern wall clock (`EventWhen` in
  `types.ts`).
- `server/event-edit.ts`: `parseEditRequest`, `validateEdit`, `currentValues`,
  `findConflicts`, `buildEventPatch`, `countOwnValues`, `restoredAttendees`,
  `auditEntry`.
- `google-api.ts`: `patchEvent`. `store.ts`: `appendEventEdit` (the capped
  `event-edits` list).
- `server/event-edit-service.ts`: `applyEventEdit`. The move and the restore run inside
  the sync lock. A series save patches the master and counts overrides in the instances
  from a month ago to a year ahead.
- `POST /api/calendar/event-edit`: multipart with an `edit` part. An `image` part and
  `notify: true` are refused with 400 until phases 4 and 5.
- Checked on the test calendar: switching an event between timed and all-day works with
  the unused field sent as `null`, and a time on a DST night is saved correctly.
- Tests: `tests/member-calendar-event-draft.test.ts`,
  `tests/member-calendar-event-edit.test.ts` (Google mocked, including clearing RSVPs on
  a move) and `tests/api-event-edit.test.ts`.
- Left for phase 3: the dialog needs how many occurrences have their own values before
  the series choice (R3.7). Add a read-only `GET` that returns `countOwnValues` for the
  open event.

### Phase 3: Dialog edit mode (no image)

- Split the dialog's read-only parts so each can render as view or editor:
  `src/components/MemberCalendar/EventEditor/`:
  - `useEventDraft.ts`: draft state, dirty flag, and changes from `diffDraft`;
  - `EditableHeader.tsx`: chapter select, Interest checkbox, title input;
  - `EditableWhen.tsx`: all-day checkbox and date and time inputs;
  - `EditableLocation.tsx`: input, reusing `loadGoogleMaps` for Places autocomplete when
    the key is present;
  - `DescriptionEditor.tsx`: `contenteditable` and toolbar. Paste is sanitized to plain
    text and allowed tags. Links use a small inline URL field, not `prompt`;
  - `EditActions.tsx`: Cancel, Save, Save and notify, and the scope choice (R3.7);
  - `DiscardPrompt.tsx`.
- `EventDialog.tsx`: Edit button, `editing` state, the `cancel` event handled when there are
  changes, RSVP disabled while editing, and `onEdited` to the parent.
- `api.ts`: `saveEventEdit(form)`. `CalendarView.tsx`: `handleEdited` replaces the event,
  or refetches the range after a series save.
- `MemberCalendar.css`: edit-mode styles, using the dialog's existing tokens.
- Check in the browser: keyboard only, screen reader labels, narrow screens, and Escape
  with and without changes.

**Done.**

- `EventEditor/`: `useEventDraft`, `EditableHeader`, `EditableWhen`, `EditableLocation`,
  `DescriptionEditor` (toolbar, inline link field, plain-text paste), `EditActions` with
  `ScopeChoice`, and `DiscardPrompt`. `event-draft.ts` gains `rebaseDraft` for conflicts.
- `EventDialog.tsx`: Edit button for editors on site-organized events (`organizedBySite`
  on `CalendarEvent`); a note on others. RSVP buttons are disabled while editing. Focus
  goes to the title on entering edit mode and back to Edit after.
- `GET /api/calendar/event-edit?eventId=&fields=` returns how many occurrences have their
  own value per field, for the series choice note.
- `api.ts`: `saveEventEdit`, `fetchSeriesOwnValues`, and `EditConflictApiError` carrying
  the fields and current event. `CalendarView` replaces the event, or reloads after a
  series save. `MemberCalendarApp` passes `canEditEvents`.
- Checked in Chrome against the test calendar (dev server with `GBVA_EVENTS_CALENDAR_ID`
  pointed at it): edit mode layout, Escape with changes shows the discard prompt
  (focus on Keep editing), a title save, a series location save with "1 event has its
  own location", and a conflict (the location is replaced with Google's value and
  highlighted).
- Not done in phase 3:
  - "Save and notify" is hidden until phase 5.
  - Places autocomplete on the location (R2): left out. The Maps loader doesn't load
    the Places library, and new keys need Places API (New). Plain text works for every
    location in use; revisit if editors ask.
  - A narrow-screen and screen-reader pass still needs a person: the browser window
    couldn't be resized from automation.

### Phase 4: Hero image

- `src/components/MemberCalendar/EventEditor/ImageDialog.tsx` and `resize-image.ts`
  (canvas `createImageBitmap` → JPEG at most 2400 px and 4 MB).
- `google-auth.ts`: `SCOPES.driveFile`, delegated like calendar and sheets.
- `google-api.ts`: `uploadDriveFile(folderId, name, mimeType, bytes)` (multipart upload,
  `supportsAllDrives`), `shareDriveFileWithLink(fileId)` and `trashDriveFile(fileId)`.
- The service uploads, shares with link, patches the attachments, and trashes the upload
  on failure.
- Tests: magic-byte check, attachment merge order, sharing failure reported but not
  fatal, trash on failed patch.

**Done.**

- `EventEditor/ImageDialog.tsx` (nested dialog: choose or drop, preview, Remove image,
  Done, Cancel; its Escape and close stay inside it) and `resize-image.ts` (PNG, JPEG or
  WebP in; anything over 2400 px or 4 MB is re-encoded as JPEG on white).
- `changes.image` is `{ from: <image version the editor saw> | null, to: "set" | "remove" }`,
  so a hero someone else changed is a conflict like any other field. Series saves count
  occurrences with their own image too.
- `event-edit.ts`: `imageTypeOf` (magic bytes), `imageFileName`, `mergeHeroAttachment`.
  `google-api.ts`: `uploadDriveFile`, `shareDriveFileWithLink`, `trashDriveFile`.
- The service uploads and shares before the sync lock, then patches with
  `supportsAttachments`; any failure after the upload trashes it. A sharing failure
  saves anyway and the dialog says guests can't open the image.
- The session returns `canEditEventImages` (editor and `EVENT_IMAGES_FOLDER_ID` set);
  without it the image stays read-only and the route refuses image changes.
- Checked in Chrome on the test calendar in a narrow window: a 3200 px PNG became a
  2400×1350 JPEG (74 KB) named `2026-12-23 RVA - [PRD 018 img] Cookout.jpg`, attached
  first, shared "anyone with the link" and not discoverable, shown through the image proxy;
  Escape in the image dialog closed only it; Remove image saved. Test event deleted and
  upload trashed.

### Phase 5: Save and notify

- `src/lib/member-calendar/server/event-edit-notify.ts`: recipients (people with Yes or
  Maybe, without group addresses; for a series, occurrences in the next 60 days) and the
  change summary and HTML, escaped.
- `email.ts`: sending one message per recipient, using Resend's batch send for up to 100
  at a time.
- Wire `notify` into the service, and the count into the dialog's button (R6.4) from the
  event's `counts`.
- Privacy policy copy (`src/content/page-copy/privacy.json` or `members/privacy.astro`).
- Tests: recipients exclude groups, No and no-answer; the subject and body escape values;
  a failed email still saves.

**Done.**

- `server/event-edit-notify.ts`: `notifyRecipients` (Yes and Maybe once each; never groups,
  the calendar, `calendar-automation@`, rooms, No or no answer), `formatWhen`,
  `changeLines` and `notifyEmail` (every value escaped, subject on one line, a link to
  `?event={id}`).
- `email.ts`: `sendPersonalEmails`, one message per person through Resend's batch send,
  100 at a time. It never throws; failures are counted.
- The service emails after the save, outside the sync lock. A series save emails people
  going on any occurrence in the next 60 days. The response's `notified` is
  `{ sent, failed }`, with `error: true` when the emails couldn't be prepared at all, and
  the audit records `notified`.
- `EditActions`: "Save and notify" with the Yes + Maybe count, disabled for a one-off event
  with no one going. The series choice says who gets emailed. The saved message reads
  "Saved. Emailed 11 people; 1 couldn't be emailed."
- Privacy policy (`page-copy/privacy.json`): the change email, and Resend's use for it.
- Checked in Chrome on the test calendar: "Save and notify 1" on an event with one Yes
  guest; disabled with no count on an event with no one going; a plain Save sent nothing.
  A live Save and notify on a test event with one test Yes guest reported "Saved. Emailed 1 person." and Resend accepted it (`sent=1 failed=0`).

### Phase 6: Board refresh, docs and wrap-up

- Refresh `#events-calendar` after title, date or time saves (R7.2).
- `docs/GOOGLE_CALENDAR_SETUP.md` (R8), and a short "Editing events" note in `README.md`
  for officers.
- Tick the acceptance criteria and set Status to implemented.

**Done.**

- The save service refreshes `#events-calendar` after a save that changes the title, date
  or time, after the response (`waitUntil`) and only when the board is set up. A failure
  is logged; the daily cron catches up.
- `docs/GOOGLE_CALENDAR_SETUP.md`: Part B lists all three delegated scopes, and step 12
  covers editors, the image folder and its sharing setting, email, and the probe.
- `README.md`: "Editing Member Calendar Events (Officers)".
- Acceptance criteria: ticked where tests, the probe or the browser checks cover them.
  The hand checks are recorded below.

**Hand checks (2026-12-19), on the test calendar with a dev server:**

- By keyboard alone: Edit, then the chapter, Interest, start date, start and end times,
  and a bold word in the description (Cmd+B), then Save. Google had exactly those
  values, and the one Yes guest was still Yes after the time move (`rsvpRestore=restored`).
- Two fixes from this pass:
  - Tab went from the title to Cancel, Save and close, then back down to the chapter,
    because CSS put the buttons first. The markup is now in layout order.
  - Screen readers read the toolbar buttons as "B Bold" and "• List (bulleted)". They
    now have plain names: Bold, Italic, Bulleted list, Numbered list.
- Every visible control in edit mode has a name (24 of 24). An empty title is marked
  invalid and described as "Add a title.", and Save is disabled.
- A new image showed in the dialog, the list view and the hover card. One fix: the
  hover card kept showing the event as it was when FullCalendar first drew it, until
  something made FullCalendar redraw that element. It now looks up the current event
  when it opens, so a new image or location shows right after the save.
- Replacing and removing the image both updated the list view without a reload.
- Not checked: the Discord thread notice. The test calendar isn't connected to Discord,
  so this needs a save on the real calendar after deploying. The webhook sync code
  didn't change in this PRD.

## Risks

| Risk                                                                                | Mitigation                                                                                                                  |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Google resets responses when the time moves                                         | Confirmed in phase 0. A second silent save restores them, inside the sync lock (R5.2, R5.3). Ship only if check 1b passes.  |
| The restore fails after the time moved                                              | Retries on 412; otherwise the save says so and logs the event ID (R5.2).                                                    |
| A guest answers between the move and the restore                                    | Only `needsAction` guests are restored, and `If-Match` guards the gap (R5.2).                                               |
| Link-shared images can be opened by anyone who has the link                         | Only cover images the site uploads, never the folder; not discoverable in search (D13).                                     |
| `document.execCommand` (bold, italic, lists) is deprecated                          | It still works in every current browser; output is re-sanitized on save. Swap for a tiny editor library later if it breaks. |
| Rich text round trip drops formatting organizers added in Google (headings, colors) | Sanitized on save to the display allowlist; the editor warns before the first save that drops something (R2).               |
| A series save replaces occurrences' own values for the changed fields               | The dialog says how many before saving (R3.7, R4.6).                                                                        |
| Service accounts can't own Drive files outside shared drives                        | Uploads run as `calendar-automation@` (R4.8), not as the service account.                                                   |
| Busy events (many RSVPs) change ETag often                                          | Conflict check compares only edited fields; retry on 412 (R4.4, R4.5).                                                      |
| A silent save still posts a Discord notice                                          | Intended (D1): Discord is where members already expect change notices, and Google edits post them too.                      |

## Decisions

| #   | Topic            | Decision                                                                                                                                      |
| --- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Notifications    | Save sends no email. Discord notices stay automatic. "Save and notify" also emails people with Yes or Maybe, never groups.                    |
| D2  | Notify channel   | The site sends the email through Resend, because Google's `sendUpdates` emails every guest or none, including invited groups.                 |
| D3  | Recurring        | This event, or the whole series for everything but date and time. No "this and following".                                                    |
| D4  | Editors          | `GBVA_EVENT_EDITORS_GROUP`, defaulting to the organizers group, checked live on every save.                                                   |
| D5  | Description      | Light rich text, edited in place, sanitized to the display allowlist on save.                                                                 |
| D6  | Edit in place    | Real form controls styled in place. `contenteditable` only for the description. A nested dialog for the image.                                |
| D7  | Conflicts        | Compare only the edited fields with what the editor started from; don't fail on unrelated changes such as RSVPs.                              |
| D8  | Image storage    | Uploaded to the existing shared image folder as `calendar-automation@` (`drive.file`). Replaced or removed images stay in Drive.              |
| D9  | Upload size      | Shrunk in the browser to at most 2400 px and 4 MB. Sent in the save request, not uploaded on pick, so a cancelled edit leaves nothing behind. |
| D10 | Banner           | "Changed since you RSVP'd" stays for other members, but not for the editor's own edit.                                                        |
| D11 | Audit            | A capped Redis list of who changed which fields, without values.                                                                              |
| D12 | Time moves       | Google clears responses when the time moves. The site puts them back with a second silent save, rather than asking everyone to RSVP again.    |
| D13 | Image sharing    | Each uploaded hero is viewable by anyone with the link, so guests with personal accounts can open it in Google Calendar.                      |
| D14 | Series overrides | A series save replaces occurrences' own values for the changed fields, as Google does; the dialog warns first.                                |

## Acceptance Criteria

- [x] A member of the editors group sees Edit on GBVA Events events. Other members don't,
      and the endpoint refuses them (403) even if they call it directly.
- [x] Changing the title, chapter, Interest flag, date and time, location and description
      saves to Google, and the dialog and calendar show the new values without a reload.
- [x] After moving an event's time, everyone's Yes, Maybe and No are unchanged.
- [ ] Save sends no email to anyone. The Discord thread gets its usual change notice.
- [x] "Save and notify" emails each Yes and Maybe person once, and no group address, No or
      unanswered guest.
- [x] Adding, replacing and removing an image works. Other attachments stay. The new image
      shows in the list, dialog and hover card.
- [x] A series save changes the title for every occurrence, after warning about any that
      had their own. A date or time change offers
      only "This event".
- [x] If another editor changes the same field first, the save is refused with a clear
      message. An RSVP arriving meanwhile doesn't block the save.
- [x] Cancel, Escape and backdrop click ask before discarding changes, and only then.
- [x] Edit mode works by keyboard alone, and every control has a label.
- [x] Each save adds an audit entry with editor, event and field names.
- [x] The privacy policy describes update emails.

Open items from the phase 6 wrap-up are listed under Phase 6.

## Notes

- Creating events from the calendar is the natural next PRD. It can reuse `event-draft.ts`,
  `event-edit.ts` validation, the image upload, and the editor components (R9).
- Officers can still edit in Google Calendar. Everything here reads Google fresh, so the
  two can be mixed freely.
