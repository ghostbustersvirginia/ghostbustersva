# PRD 023: Public Events

**Status:** in-progress (phases 0–3 built; live check pending)
**Author:** Jonathan Cook
**Date:** 2026-12-26

## Goal

Event editors can mark an event in the GBVA Events calendar as **public**. The site keeps a
copy of each public event on a separate public calendar, carrying changes one way, from the
private event to the copy. Each copy carries only details meant for the public, including
an optional public description.

On the member calendar, a **Public** pill marks these events, like the Interest one, and
reveals the public description.

A later PRD adds the public events page that features these events. This PRD produces the
calendar it will read.

## Background

- **The GBVA Events calendar is members-only.** Descriptions can hold details the public
  shouldn't see: meeting points, contacts, notes for members. Event pages on the main site
  are Markdown files in `src/content/events/`, written by hand, and nothing on the calendar
  reaches the public.
- **Interest events** (PRD 008) are flagged by an `Interest - ` title prefix. They show an
  `Interest` chip in the event dialog and hover card, and a marker in the calendar grid
  and search results. The Public pill follows the same pattern.
- **Editing** (PRD 018) and **creating** (PRD 019) events are open to the editors group
  (`GBVA_EVENT_EDITORS_GROUP`). Saves go through `calendar-automation@`, using domain-wide
  delegation with the `calendar.events` scope.
  - That scope can write events on any calendar that account can change. It can't create
    calendars, so the public calendar is set up by hand (R1).
- **Changes made directly in Google Calendar** already reach the site. The `events.watch`
  push webhook and the daily cron run `sync-service.ts`, which lists events from 30 days
  ago to 120 days ahead (PRD 008 R7.5, PRD 014). The copy sync uses the same triggers (R5.4).
- **Descriptions** are sanitised by `sanitizeDescription` (`logic.ts`), which allows `a`,
  `b`, `strong`, `i`, `em`, `u`, `br`, `p`, `ul`, `ol`, `li`, `span` and `div`.
  - An `<hr>` would be stripped on the next save, and Google Calendar's own editor can't
    insert one either. So the divider is a plain line of dashes (R2.2).
- **Event colours** in the Calendar API are a fixed palette of 11 (`colors.get`, `event`
  section), numbered 1–11.
  - Pistachio isn't one of them. It's a calendar colour, which is why it showed in an
    event's colour menu on a Pistachio calendar (Probe results). Public events use
    **Sage** (`2`).

## Decisions

| Question                     | Decision                                                                                                                                                                                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How is an event marked?      | **Both routes.** The editor's Public toggle, or `#public` typed into the description in Google Calendar. The hashtag is the marker, so the two can't disagree.                                                                                              |
| What does the copy carry?    | The title **without** chapter prefixes, the **public times** if set (otherwise the event's), the recurrence, the **full location**, the hero image and the **public description**. Never the private description, attendees, conference links or reminders. |
| Interest events?             | **Never public.** The toggle is off and disabled while "Gauging interest" is on, and the sync ignores `#public` on an Interest event.                                                                                                                       |
| Multi-day events?            | **The whole group.** Marking, unmarking or changing the public description of one day applies to every day in its group (PRD 017).                                                                                                                          |
| Images for the public?       | Copied from Drive into a **public Vercel Blob store**. The copy links to the Blob URL.                                                                                                                                                                      |
| Public description?          | **Required** when an editor turns Public on. A hand-typed `#public` without one still works.                                                                                                                                                                |
| Unmarked?                    | The copy is **deleted**.                                                                                                                                                                                                                                    |
| Cancelled or deleted?        | The copy **stays**, with `Cancelled - ` before its title, so the public knows it isn't happening.                                                                                                                                                           |
| Which colour?                | **Sage** (`2`). Pistachio is a calendar colour, not an event colour (Probe results), and Sage was chosen over it anyway.                                                                                                                                    |
| Which way do changes flow?   | **Private → public only.** Edits made on the public calendar are overwritten by the next sync.                                                                                                                                                              |
| If the public calendar fails | Same as Discord today: the private save succeeds, the failure is logged, and the next sync repairs the copy.                                                                                                                                                |
| A record of what was public? | An **append-only log** in Neon (R8). It's history only: the sync never reads it, so it can't drift into a second source of truth.                                                                                                                           |

## Scope

### Included

- A public calendar, set up by hand, and an env var naming it.
- The description format: the `#public` marker, a divider and a public description.
- The Public pill, with the public description on hover or click.
- A Public toggle and a public description field in the event editor and the New event form.
- Optional public start and end times, for events whose calendar times include setup and
  teardown.
- The copy sync: creating, updating, labelling as cancelled, and deleting copies, plus the
  public colour on the private event.
- Public copies of hero images in a public Vercel Blob store.
- An append-only log in Neon of each publish, update, cancel, restore and unpublish.

### Excluded

- The public events page, and anything else on the public site (a later PRD).
- Copying public-calendar edits back to the private event.
- Moving the existing Markdown events onto the calendar.

## Phases

### Phase 0: probe (blocks the rest)

1. Find out whether Pistachio is an event colour, and its ID (Probe results).
2. Create the public calendar (R1), then confirm `calendar-automation@` can insert, patch
   and delete events on it with the current scope. No new scope should be needed.
3. Insert an event with a client-chosen ID (R5.2), delete it, then insert the same ID
   again. Record whether Google accepts the reinsert, or the deleted event has to be
   patched back to `confirmed`.
4. Connect a **public** Vercel Blob store (R7.1) and upload a test image. Then add its URL
   to a test event, as an attachment with `supportsAttachments=true` and as a shared
   extended property. Record whether Google accepts a non-Drive attachment URL.

### Phase 1: description format and the pill (R2, R3)

Reading only. An event someone has marked with `#public` in Google Calendar shows the pill
and its public description. Nothing is copied yet.

### Phase 2: editor and New event (R4)

The editor sends the whole description, public block included, as the `description`
change. Its `from` is built from the event the same way, and the server compares it with
the Google event's description, rebuilt by the feed's rules (R2.7). Interest events are
compared without their block. The server saves `to` as sent, replacing phase 1's step
that put the block back under the private part (R2.6).
After a save that turns Public on or off, or changes the public text, the server copies
that to the other days in the group (R4.5) and reports how many in `otherDaysUpdated`.
"Save and notify" sends no emails when only the public details changed, and says so.

### Phase 3: the copy sync, colour, images and log (R5, R6, R7, R8)

`public-copy.ts` works out each copy and how a copy differs from it. `public-copy-service.ts`
runs a pass:
- It lists the private window with `showDeleted`, so cancellations show, and the public
  calendar once.
- It settles disagreeing day groups, then works through the units: one-off events, public
  series with their occurrences, and lone public occurrences of series that aren't public.
- It runs after site saves and creates, on each watch push, and in the daily cron, which
  also reconciles copies outside the window. `npm run sync:public-events` runs a pass, with
  `--apply`, `--from`, `--to` and `--reconcile`.
- Passes hold their own lock (`public-events-sync-lock`) rather than the RSVP sync's, since
  image copies can take longer than that lock's 20 seconds. Two passes still never overlap.
- The probe confirmed that a PATCH with `colorId: null` clears an event's colour (R6.3).

The log is migration `0003_public_event_changes`.

## Requirements

### R1. The public calendar

1. A Workspace admin creates a calendar named **GBVA Public Events**, in the same time zone
   as GBVA Events.
2. `calendar-automation@` gets **Make changes to events**. Officers get **See all event
   details**. Nobody else gets edit access, since edits made there are overwritten (R5.7).
3. `GBVA_PUBLIC_EVENTS_CALENDAR_ID` names it. It's optional: without it, marking, the pill
   and the editor all work, and nothing is copied. Copies can be backfilled later (R5.8).
4. Whether the calendar is made public in Google's sharing settings is left to the later
   public events page PRD.

### R2. The description format

1. **Marker:** an event is public when its description has a line that is exactly
   `#public`. The match ignores case and surrounding spaces, and ignores HTML tags, which
   are treated as line breaks. `#public` inside a sentence doesn't count, so
   "not #public yet" doesn't mark the event.
2. **Layout:** the site writes this layout. A blank line comes before `#public`, between
   it and the divider, and after the divider.

   ```
   <private description>

   #public
   Public times: 10:00 AM - 2:00 PM

   ----------

   <public description>
   ```

   - Saved as HTML, each line becomes a `<br>`-separated line, as the editor writes today.

3. **Reading:**
   - The **private description** is everything before the `#public` line.
   - The **public description** is everything after the first divider below it: a line of
     3 or more `-` characters (a leftover `<hr>` also counts).
   - `#public` with nothing after it means an empty public description.
   - **Public times** (R4.9): a `Public times:` line between `#public` and the divider. It
     holds a start and end time, separated by `-` or `–`, in the event's time zone, such as
     `10:00 AM - 2:00 PM` or `10am-2pm`. It has no dates, so it fits every occurrence of a
     series, and an end time before the start time means the next day.
   - Other text between `#public` and the divider is treated as part of the public
     description, so a hand-typed layout that skips the divider still works.
4. **The public description** is sanitised like the rest of the description, and counts
   toward Google's description length limit (PRD 018 `MAX_DESCRIPTION_LENGTH`) together
   with the private part.
5. **Two modules:**
   - `server/public-events.ts` has `parsePublicDescription(html, { interest })`, which
     returns `isPublic`, `privateHtml`, `publicHtml`, `publicTimes` and `invalidTimes`.
     It runs on the server, because each part is cut from the sanitised HTML and sanitised again to
     close any tags the cut left open.
   - `public-events.ts` is browser-safe, so the editor can use it. It has
     `composeDescription({ privateHtml, isPublic, publicHtml, publicTimes }) → html`,
     `parsePublicTimes` and the time formatting.
   - Parsing what `composeDescription` writes gives back the same parts.
6. **Saving the description:** the editor's description field is the private part, and
   the public fields are separate (R4). A save sends the whole description, composed from
   both (R2.5), and the conflict check compares it with the event's description as the
   feed reads it. A save that doesn't change the description leaves it alone, so a
   hand-typed block on an Interest event stays until the description is next saved.
7. **Event model:** the event feed gains `isPublic`, `publicDescriptionHtml` and
   `publicTimes`. `isPublic` is false for an Interest event, whatever its description says
   (R4.10).
   `descriptionHtml` becomes the private part only, so the dialog no longer shows the
   marker, divider or public text inline.

### R3. The Public pill

1. **Where:** everywhere the Interest marker appears. That's a `Public` chip in the event
   dialog header and the hover card, and a small marker in the calendar grid and search
   results, both with the title "Public event".
2. **Look:** the chip uses the Interest chip's shape, coloured to match the public event
   colour (R6), with enough contrast in both themes.
3. **The public description, in the dialog** (not in edit mode):
   - Hovering the pill, or focusing it with the keyboard, shows a popover with the public
     times, when set ("Public: 10:00 AM – 2:00 PM"), and the public description.
   - Clicking or tapping toggles it open and closed, and it stays open until the next
     click, Escape, or a click outside it. That makes it work on touch screens.
   - The pill is a `button` with `aria-expanded`, and the popover is linked by
     `aria-controls`.
   - With no public description, which only happens with a hand-typed `#public` (R4.8),
     the popover reads "No public description. The public sees the title, time and place."
4. **In the hover card, grid and search results** the pill is only a marker, with no
   popover.

### R4. Editing

1. **Public toggle:** a **Public event** checkbox next to "Gauging interest" in the editor
   header (`EditableHeader.tsx`), and on the New event form (PRD 019). It's disabled while
   "Gauging interest" is checked (R4.10).
2. **Public description field:**
   - It appears under the description editor while Public is on, using the same rich-text
     editor and the hint "Shown to the public instead of the description above."
   - Turning Public off hides the field but keeps what was typed until the dialog closes,
     so turning it back on loses nothing.
   - Saving with Public off drops the public description.
3. **Saving:**
   - The private description, the toggle and the public description are composed into one
     `description` (R2.5).
   - They count as the existing `description` field for conflict checks (PRD 018 R4.4), the
     edit log and the series choice (R3.7). No new edit field is added.
   - A save that only turns Public on or off is a description change.
4. **Series:** the toggle follows the editor's existing scope. "This event" marks one
   occurrence; "All events" marks the series.
5. **Multi-day events** (PRD 017, PRD 019):
   - Turning Public on or off, or changing the public description, applies to **every day
     in the event's group**, whatever the editor's scope.
   - The save writes each day's description, keeping each day's private part, and each
     day's own public times (R4.9).
   - The dialog says so above the public description: "Applies to all 3 days. Each day
     keeps its own public times." The New event form leaves off the second sentence,
     since all its days get the same times.
   - The New event form marks every day it creates.
   - A day added to a public group later becomes public on the next sync (R5.11).
6. **Notify:** "Save and notify" (PRD 018 R6) doesn't mention the public change. The
   email describes changes members see, and the public text isn't one of them. If the
   public details are the only change, nobody is emailed, and the dialog says "Only the
   public details changed, so no one was emailed."
7. **Hand-typed markers:** an editor who opens an event marked in Google Calendar sees the
   toggle on, and its public description in the field.
8. **Public description is required:** with Public on, Save stays disabled until the
   public description has text. The hint reads "Required for public events." A `#public`
   typed in Google Calendar without one still marks the event (R2.3, R3.3).
9. **Public times** (optional):
   - Calendar times often include setup and teardown. **Public start** and **Public end**
     time fields under the toggle let the copy show the times the public should come.
   - Both or neither: one without the other is a validation error.
   - They must fall within the event's own times, or the editor says "Public times must be
     within the event's times."
   - Times only, no dates, saved as the `Public times:` line (R2.2). In a series they apply
     to every occurrence. All-day events don't offer them.
   - They're stored in the description, so they also count as a description change
     (R4.3). On a multi-day event, each day keeps its own.
10. **Interest events are never public:**
    - While "Gauging interest" is checked, Public is unchecked and disabled, with the hint
      "Interest events can't be public."
    - Checking "Gauging interest" on a public event unchecks Public. The public
      description and times stay in the form until the dialog closes, so unchecking
      Interest again before saving restores them.
    - The save removes the public block, so the copy is deleted (R5.5).

### R5. The copy sync

1. **What it does:** for each event in the window, compare the private event with its
   copy, then create, patch, relabel or delete the copy to match R5.3. It writes only to
   the public calendar, apart from the colour (R6).
2. **Linking:**
   - Each copy gets a **deterministic ID**: base32hex of a hash of the private event ID,
     since Google event IDs allow only `a–v` and `0–9`. Recurring-instance IDs contain `_`,
     so they can't be used directly.
   - **A deleted copy's ID can't be inserted again** (409, Probe results): Google keeps the
     deleted event, as `cancelled`. Marking an event public again after unmarking it, or
     creating a copy that the reconcile deleted, restores that copy instead: on a 409 the
     sync sends a `PUT` of the full copy with `status: confirmed`.
   - The copy also stores the private event ID in a private extended property,
     `gbvaSourceEventId`, so orphans can be found with an `events.list`
     `privateExtendedProperty` filter.
   - Nothing is written to the private event to link the two, so the sync never triggers
     itself.
3. **The copy's fields:**

   | Field                     | Value                                                                                   |
   | ------------------------- | --------------------------------------------------------------------------------------- |
   | `summary`                 | The title without the chapter prefix. `Cancelled - ` before it when cancelled (R5.5).   |
   | `start`, `end`            | The public times on the event's date, if set and valid. Otherwise as the private event. |
   | `recurrence`              | As the private master (R5.6).                                                           |
   | `location`                | The full location.                                                                      |
   | `description`             | The public description only, sanitised. Empty if there isn't one.                       |
   | `attachments`             | The public Blob image (R7), sent with `supportsAttachments=true`. Never the Drive file. |
   | `extendedProperties`      | `private.gbvaSourceEventId`, and `shared.gbvaImageUrl` when there's an image (R7).      |
   | `attendees`, `reminders`… | Never copied. `guestsCanSeeOtherGuests` false. No conference data.                      |

4. **When it runs:**
   - **After a save or create** from the site, for the events just written. It's best
     effort, inside the request, after the private save has succeeded.
   - **On each watch push and the daily cron**, over the sync's listing (30 days back to
     120 ahead). This picks up `#public` typed in Google Calendar and edits made there.
   - **Daily reconcile:** the cron also lists copies by `gbvaSourceEventId` and deletes
     those whose private event is no longer marked. It leaves copies of cancelled events
     alone (R5.5).
   - Runs hold a lock of their own, so two never overlap.
5. **Unmarked, cancelled or deleted:**
   - **Unmarked** (the toggle turned off, or `#public` removed): the copy is deleted.
   - **Cancelled or deleted** (Google reports both as `status: cancelled`): the copy stays,
     with `Cancelled - ` before its title and its other fields unchanged.
   - If the private event is restored, the prefix comes off on the next sync.
   - To take a cancelled event off the public calendar, an editor unmarks it before
     cancelling.
6. **Recurring events:**
   - A marked series is copied as one recurring event with the same rule.
   - Occurrences with their own changes are mirrored as exceptions on the copy, matched by
     `originalStartTime`.
   - An occurrence that isn't marked while its series is, or the reverse, follows R5.5 for
     that occurrence alone: deleted if unmarked, labelled if cancelled.
7. **One-way:** a copy that differs from what R5.3 gives is overwritten, including edits
   made on the public calendar. Each sync compares field values first, so an unchanged copy
   is never patched.
8. **Backfill:** `npm run sync:public-events` runs one sync pass. It's dry run by default;
   `--apply` writes, and `--from` and `--to` widen the window. It's for setting up the
   calendar after marked events already exist, and for past events outside the window.
9. **Failures:** a failed copy write is logged with the private event ID, and the next pass
   retries it. Saving the private event never fails because of the copy. A site save that
   couldn't update the copy tells the editor "Saved. The public copy will catch up shortly."
10. **Past events:** copies are never deleted for being in the past. The later public page
    can show history.
11. **Multi-day groups:** the sync treats a day group (PRD 017) as one.
    - If its days disagree, after a hand edit in Google Calendar, the day updated most
      recently (`updated`) wins. Its marker and public description are written to the other
      days' descriptions, keeping their private parts and public times.
    - Each day still gets its own copy.
12. **Interest events:** an event with the Interest prefix is never public. The sync
    deletes its copy if it has one, and doesn't colour it. If `#public` was typed by hand,
    it's left in the description and takes effect once the Interest prefix is removed.
13. **Invalid public times:** a `Public times:` line typed by hand that doesn't parse, or
    falls outside the event's times, is ignored. The copy uses the event's times, and the
    problem is logged with the event ID.

### R6. The public colour

1. **While marked:** the sync sets the private event's `colorId` to the public colour,
   **Sage** (`2`). It's a constant in `public-events.ts`.
2. **Enforced:** a marked event with another colour is set back on the next sync, so the
   colour always means public in Google Calendar.
3. **Unmarked:** the colour is cleared, back to the calendar's default, but only if it's
   still the public colour, and only when the event stops being public: when its copy is
   deleted, or a site save unmarks it. A colour someone chose after unmarking is left
   alone, and so is Sage chosen by hand for an event that was never public.
4. **The site's own saves** set or clear the colour in the same PATCH as the description,
   so the change shows straight away. That PATCH sends only `colorId` beyond the edited
   fields, never `attendees` (PRD 018).
5. **No loop:** the colour write triggers a watch push, and that pass finds nothing to change.

### R7. Public images

1. **Store:** a **public** Vercel Blob store, separate from PRD 009's private resize cache,
   connected with the env prefix `PUBLIC_BLOB` so its variables don't clash. It's
   reached by `PUBLIC_BLOB_STORE_ID` and Vercel OIDC, passed as `storeId`, since
   `BLOB_STORE_ID` is PRD 009's private store. There's no read-write token.
2. **Copying:**
   - When a public event has a hero image (PRD 009), the sync reads it from Drive and
     resizes it with PRD 009's pipeline to a 1200px-wide WebP.
   - It's uploaded to `public-events/<copy ID>-<version>.webp`. The version is the Drive
     file's modified time, as in `blobPathname`.
   - The copy links to it (R5.3).
3. **Unchanged images** aren't copied again: the pathname already exists, so the sync skips
   the upload.
4. **Clean-up:** when the image changes or is removed, the old blob is deleted. Unmarking
   deletes the copy's blobs (R5.5). A cancelled copy keeps its image.
5. **Failures:** an image that can't be read or uploaded leaves the copy without one, and
   is logged once per file, as PRD 009 does. The next sync retries.
6. **No Drive change:** the Drive folder stays shared with members only.

### R8. The publish log

1. **Table:** `public_event_changes` in Neon (PRD 022), with:
   - `id` (identity), `at` (timestamptz, default now)
   - `event_id` (the private event) and `copy_id`
   - `action`: `published`, `updated`, `cancelled`, `restored` or `unpublished`, enforced
     by a check constraint
   - `source`: `site`, `sync` or `backfill`, also checked. `sync` is a watch push or the
     daily cron, which covers changes made in Google Calendar.
   - `editor_email`: the signed-in editor for `site`, otherwise null
   - `title`: the copy's title at the time
   - `fields` (text[]): for `updated`, which copy fields changed (`title`, `time`,
     `location`, `description`, `image`, `recurrence`)
   - An index on (`event_id`, `at`). The migration is additive, as PRD 022 requires.
2. **When a row is written:** only after the public-calendar write it describes has
   succeeded. A pass that finds nothing to change writes nothing (R5.7), so retries and
   repeated watch pushes don't add duplicate rows.
3. **Append-only:** rows are never updated or deleted, and are kept forever (PRD 022).
4. **History only:** the sync, editor and pill never read the log. If it's missing rows
   or Neon is down, nothing else changes.
5. **Failures:** a failed insert is logged with `warnDb` and the sync carries on, as for
   the other logs (PRD 022).
6. **Multi-day groups and series:** each day's copy gets its own rows. A series copy is
   logged once, and occurrence exceptions are logged as `updated`, with the occurrence's
   start time in `fields`.
7. **No screen yet:** the log is read in Neon (`npm run db:studio`) or by the later public
   events page PRD. An officer-facing view or CSV is out of scope.

## Environment

| Variable                         | Required | Purpose                                                                                   |
| -------------------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `GBVA_PUBLIC_EVENTS_CALENDAR_ID` | No       | The public calendar (R1.3). Without it, nothing is copied.                                |
| `PUBLIC_BLOB_STORE_ID`           | No       | The public Blob store (R7.1), reached with Vercel OIDC. Without it, copies have no image. |

No new Google scope: `calendar.events` covers writing events to the new calendar. The
log (R8) uses the existing `DATABASE_URL`; without it, nothing is logged and the rest works.

## Acceptance Criteria

- [ ] An editor turns on Public with a public description and saves. The description reads
      private text, `#public`, the divider and public text. The event turns the public
      colour, and its copy appears on the public calendar with the clean title, time,
      place, image and public description only.
- [ ] Typing `#public` on its own line in Google Calendar has the same effect within a
      minute (the watch push), with no site save.
- [ ] "Not #public yet" in a sentence doesn't mark the event.
- [ ] The dialog shows the Public pill. Hover or focus shows the public description; a
      click or tap toggles it; Escape closes it. The dialog's description doesn't show the
      marker, divider or public text.
- [ ] The pill appears in the hover card, grid and search results wherever Interest does.
- [ ] Editing the private title, time or place updates the copy. Editing the private
      description alone doesn't touch the copy. Editing the copy directly is undone by the
      next sync.
- [ ] Turning Public off deletes the copy and clears the colour. A colour chosen by hand
      afterwards stays.
- [ ] Cancelling or deleting a public event keeps its copy, titled `Cancelled - …`.
      Restoring it removes the prefix.
- [ ] A public recurring series is one recurring copy. A moved occurrence moves on the copy,
      and an unmarked occurrence disappears from it.
- [ ] New event with Public on creates every day's copy for a multi-day event.
- [ ] Turning Public on for one day of a multi-day event marks every day. Typing `#public`
      on one day in Google Calendar marks the rest on the next sync.
- [ ] Public can't be turned on for an Interest event. Checking "Gauging interest" on a
      public event and saving deletes its copy. `#public` typed on an Interest event is
      ignored until Interest is removed.
- [ ] Save is disabled with Public on and no public description.
- [ ] Public times of 10:00 AM – 2:00 PM on an 8:00 AM – 4:00 PM event give a 10–2 copy.
      Times outside the event's are refused in the editor, and ignored if typed by hand.
- [ ] A public event's hero image appears on the copy from the public Blob store. Changing
      the image replaces the blob, and unmarking deletes it.
- [ ] With `GBVA_PUBLIC_EVENTS_CALENDAR_ID` unset, marking and the pill work and nothing is
      copied. Running the backfill after setting it creates the missing copies, and a second
      run changes nothing.
- [ ] A failure writing the public calendar doesn't fail the private save, and is logged.
- [ ] Publishing from the site, typing `#public` in Google Calendar, editing the title,
      cancelling, restoring and unpublishing each add one log row, with the right action,
      source and (for site saves) editor. A sync pass with nothing to change adds none.
- [ ] With Neon unavailable, copies are still written, and the failed log insert is
      reported in the logs.
- [ ] Tests cover parsing and composing (round trips, hand-typed layouts, HTML input), the
      copy fields, public times, day groups, Interest events, unmark/cancel/restore,
      recurrence exceptions, images, the reconcile and the log rows (PGlite).

## Probe results

Phase 0, 2026-12-26, run with `npm run probe:public-events` against GBVA Public Events as
`calendar-automation@` (delegated, `calendar.events` scope). The probe's test events and
image were deleted afterwards.

| Check | Question                                                   | Result                                                                                                                                                                                                                                                             |
| ----- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1     | Is Pistachio an event colour?                              | **No.** `colors.get` needs the `calendar` scope, which the site doesn't have, and returns no names anyway. Pistachio appeared in an event's colour menu, but choosing it left the event with no `colorId`: it's the calendar's own colour. **Sage (`2`) is used.** |
| 2a    | Can `calendar-automation@` insert with a client-chosen ID? | ✔ 200. No new scope needed. It has owner access to the calendar.                                                                                                                                                                                                   |
| 2b    | Can it patch the event?                                    | ✔ 200                                                                                                                                                                                                                                                              |
| 2c    | Can it delete the event?                                   | ✔ 204                                                                                                                                                                                                                                                              |
| 3a    | Does inserting a deleted event's ID again succeed?         | ✖ **409.** See R5.2.                                                                                                                                                                                                                                               |
| 3b    | Can the deleted event still be read?                       | ✔ 200, `status: cancelled`                                                                                                                                                                                                                                         |
| 3c    | Does a `PUT` with `status: confirmed` bring it back?       | ✔ 200                                                                                                                                                                                                                                                              |
| 4a    | Can anyone fetch an image from the public Blob store?      | ✔ 200, `image/jpeg`, with no credentials. The store is reached by `PUBLIC_BLOB_STORE_ID` and OIDC.                                                                                                                                                                 |
| 4b    | Does Google accept a Blob URL as an attachment?            | ✔ 200, with `supportsAttachments=true`                                                                                                                                                                                                                             |
| 4c    | Is the attachment kept as sent?                            | ✔ `fileUrl` unchanged, no `fileId`                                                                                                                                                                                                                                 |
| 4d    | Is the shared extended property kept?                      | ✔                                                                                                                                                                                                                                                                  |
| 4e    | Does the attachment show in Google Calendar, and open?     | ✔ It shows, and clicking it opens the image.                                                                                                                                                                                                                       |
