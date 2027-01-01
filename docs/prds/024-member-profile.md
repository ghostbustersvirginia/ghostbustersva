# PRD 024: Member Profiles and Attendance

**Status:** built (phases 0–5, R9.2 and the rename repair); not yet deployed
**Author:** Jonathan Cook
**Date:** 2026-12-27

## Goal

Every GBVA member gets a profile page in the member area, at an address based on their
Discord username. On it, a member can:

- choose a custom address and a **display name** that the site uses everywhere in place
  of their Google name;
- enter a **birthday**, for an officers' birthday list (Discord shout-outs come later);
- **mark that they attended** an event they RSVP'd Yes or Maybe to in the last 90 days,
  by uploading a photo from it to the club album.

Marks are on the honour system, and officers get a list to review them. Requiring an
RSVP before a member can mark attendance encourages members to RSVP.

Achievements (badges based on attendance) come in a later PRD. This one stores
attendance so that badges can be counted from it.

## Background

- **Identity is the Google sign-in email.** `MemberSession` (`session.ts`) holds `email`
  and `name`, both from the Google ID token, in a signed cookie that lasts 30 days. Most
  accounts are personal Gmail (PRD 008, Q5).
- **Discord linking is optional today.** `discord_links` (PRD 022, R4) maps
  `member_email` → `discord_id` (unique) and `username`, which is saved when the member
  links. Members can unlink (`/api/auth/discord/unlink`). `discordLinkingEnabled()` is false
  when the Discord env vars aren't set.
- **The Google name is used in many places.** `session.name` becomes:
  - the attendee `displayName` written on RSVP (`logic.ts`);
  - the cached name in Redis `member-name:<email>`;
  - `member_name` in `late_rsvp_changes` and `photo_uploads`;
  - "Uploaded by …" in photo descriptions (PRD 021, R3.6).
- **Attendee lists show Google's stored name first.** `displayNameFor` (`logic.ts`) uses
  `attendee.displayName` before our cached name. An attendee on an event already written
  keeps the old name until the event is written again.
- **There's no lasting record of RSVPs.** Google Calendar is the source of truth. Redis
  keeps `rsvp-status:*` snapshots for change detection, and they expire after 400 days. The
  sync lists only from 30 days ago to 120 days ahead.
- **Photo uploads** (PRD 021) go from the browser straight to Google Photos. The server
  calls `batchCreate` in `/api/photos/create`, then writes `photo_uploads` and
  `photo_upload_items`. The site can't read or delete from the album.

## Decisions

| Question                      | Decision                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who sees profiles?            | **Signed-in members only.** Only the owner can edit.                                                                                                                                                    |
| Discord required?             | **Yes.** A member without a linked Discord account is sent to link one before using any member page. Unlinking becomes relinking.                                                                       |
| Profile identity              | A **stable profile ID** that never changes. The address can change, and old addresses aren't redirected.                                                                                                |
| Address (slug)                | The custom slug if set, otherwise the Discord username. Unique across all members.                                                                                                                      |
| Display name                  | Optional. When set it replaces the Google name **everywhere**. Whitespace is trimmed and collapsed. Two members can't share a display name. It's checked against other display names, not Google names. |
| Existing RSVPs after a rename | Future events the member RSVP'd to are rewritten with the new name. Past events keep the old name.                                                                                                      |
| Birthday                      | Month and day required, year optional. Used for an officers' birthday list. No automatic Discord shout-out for now. All members are adults.                                                             |
| Change limits                 | Slug, display name and birthday share one limit: **3 saves, on any days. Once all 3 are used, none until 7 days after the day of the third.** Setting a field the first time doesn't count.             |
| RSVP record                   | A new `member_rsvps` table in Neon, kept forever. No backfill: it starts empty when this ships.                                                                                                         |
| Attendance                    | Self-reported, **per event**, for events the member RSVP'd Yes or Maybe to that started in the last 90 days. A photo is required.                                                                       |
| Without an RSVP               | Can't be marked. This is on purpose, to encourage RSVPs.                                                                                                                                                |
| Review                        | Honour system. Officers get a review list with the photos and can remove a mark.                                                                                                                        |
| Photos not set up             | Attendance can't be marked. That's acceptable.                                                                                                                                                          |
| What a profile shows          | Display name, Discord username, birthday (month and day) and **events attended count**. Nothing else for now.                                                                                           |
| Achievements                  | A later PRD.                                                                                                                                                                                            |

## Scope

### Included

- Requiring a linked Discord account to use the member area.
- A `member_profiles` table, profile IDs, slugs and the profile page.
- Display name: editing it, keeping it unique, and using it everywhere `session.name` is
  used today.
- Birthday: editing it, and an officers' birthday list.
- A `member_rsvps` table written on every RSVP made on the site or found by the sync.
- Marking attendance through the photo upload flow, and an officers' review list.
- Links to profiles from the userbar and from attendee names.

### Excluded

- Achievements and badges.
- Public (non-member) profiles.
- Backfilling `member_rsvps` from Google Calendar or Redis snapshots.
- Marking attendance without a photo, or for events without an RSVP.
- Profile photos or avatars beyond what Discord provides.
- Redirects from old slugs.
- An automatic Discord birthday shout-out (a later PRD can add it from the stored birthdays).

## Phases

### Phase 0: probe (done, 2026-12-27)

1. Write an attendee with a custom `displayName` for a **Gmail** account. Read the event
   back as calendar-automation@ and look at the event in the member's own calendar. **Does
   Google keep our `displayName`, or replace it with the account's profile name?** If it
   replaces it, attendee lists must use our name before Google's, so `displayNameFor`
   changes its order (R4.4).
2. Patch the `displayName` of an existing attendee without changing their
   `responseStatus`, with `sendUpdates=none`. **Is it a silent change, with no email to the
   member?**

`npm run probe:member-profile` (`scripts/member-profile-probe.ts`), on the PRD 012 test
calendar and accounts. The answers are under **Probe results**.

### Phase 1: Discord required, profiles and slugs (R1, R2, R3)

Built:

- Migration `0004_member_profiles` adds `member_profiles` and `member_profile_changes`,
  with every R2.1 column, so phases 2 and 4 need no new table.
- `/api/auth/discord/start?return=/members/…` keeps the page in a short-lived
  `gbva_discord_return` cookie, and the callback goes back there (R1.2). Only paths
  under `/members/` are accepted.
- **Later, linking became optional (R1):** `requireMember` no longer checks for a link,
  and `allowUnlinked`, `discord_required`, `hasDiscordLink` and `DiscordRequiredPanel`
  are gone. The pages show a link attempt's result with `DiscordStatusNotice`, and the
  member's own profile has **Link Discord**. At first, the pages showed **Link your
  Discord account** and the APIs answered `403 discord_required` until the member
  linked.
- `/api/auth/discord/unlink` is gone. The user menu has **Change Discord Account** and
  **My Profile** (R1.3, R9.1). Officers unlink with `npm run discord:unlink -- <email>`.
- Profiles are made on sign-in, after linking, and by `/members/u/me` for members who
  signed in before this shipped (R2.3).
- `/members/u/<slug>` (rendered per request) and `/api/profile` (`GET ?slug=`,
  `PATCH { slug }`). The page shows the name, Discord username and address. The
  member's own has **Edit** for the address, with the changes left.
- **Choosing** a custom address while it follows Discord doesn't count against the
  limit, since it sets an empty field. Changing or clearing a custom address does
  (R2.5).

Left for later phases: display name and birthday in the form (R4, R5), the attended
count (R7.8), and attendee names linking to profiles (R9.2).

### Phase 2: display name everywhere (R4)

Built:

- `PATCH /api/profile` takes `displayName` along with `slug`, as one save. An empty or
  null name goes back to the Google name. Setting a name for the first time is free;
  changing or clearing one counts (R2.5). The unique `display_name_key` index decides
  races (`409 name_taken`).
- The session cookie's `n` is the effective name: set at sign-in from the profile,
  reissued by a save, and refreshed from Neon at each membership re-check (R4.4).
  Everything that used `session.name` (RSVPs, late changes, photo descriptions, the
  userbar) now gets the display name without further changes.
- A save that changes the effective name updates the Redis `member-name:` cache and
  runs the rename job (R4.5, `profile-rename.ts`) after the response with `waitUntil`.
- Callers that only have the session's name (the Discord callback, `/members/u/me`)
  pass it as `newGoogleName`. That's used only when creating a profile, so a display
  name never overwrites `google_name`.

### Phase 3: RSVP record (R6)

Ships before phase 4 and, ideally, as early as possible, since it starts with no history.
It doesn't depend on phases 1–2 and can be built first.

Built: migration `0005_member_rsvps`, `db/member-rsvps.ts`, and `server/rsvp-record.ts`,
called from `applyRsvp` and `syncRecentEvents` (R6). It started empty, and the sync records
only changes, so answers from before launch were missing. **Backfill (added after launch):**
`server/rsvp-backfill.ts`, run once by the daily `renew-watch` cron after its sync, adds a
row for each guest on Google Calendar events from 365 days ago to 180 days ahead, leaving
existing rows alone. A Redis marker (`member-rsvps-backfill`) stops it from running again;
its value has the counts. Tests: `tests/member-rsvps-backfill.test.ts`.

**The rename repair (R4.5)** isn't driven from `member_rsvps`: a `removed` row can't tell a
failed rename apart from an officer removing the member in Google, since the sync records
both the same way. It has its own table, built after phase 5: migration
`0007_member_rename_repairs`, `db/rename-repairs.ts` and `server/rename-repair.ts`.

### Phase 4: birthday and birthday list (R5)

Built: the birthday in the profile form and on the profile (`PATCH /api/profile` takes
`birthday: { month, day, year? } | null`, error `birthday_invalid`), the officers' list at
`/members/birthdays` with **Birthday List** in the account menu, `GET /api/birthdays`
and `/api/birthdays.csv`, and the privacy copy (R5.4). The sign-in handling the profile
page had is now `MemberGate`, shared by both pages.

- **The year:** the profile shows month and day to everyone, the owner included; only
  the owner's form shows the year. The list and CSV show the age the member turns, never
  the year.
- **Who's listed:** every profile with a birthday. Profiles stay after a member leaves
  (R2), and there's no cheap check of the members group for everyone at once, so a
  former member stays on the list until their profile is removed by hand.
- The privacy page no longer says other members never see your Discord username:
  profiles show it (phase 1).

### Phase 5: attendance and the review list (R7, R8)

Built: migration `0006_event_attendance`, the rules in `member-calendar/attendance.ts`,
`db/attendance.ts`, and the mark written in the upload statement (`recordPhotoUpload`).
Routes: `GET /api/attendance/mine` (the count, the events to mark, and `?event=` for one
event), `GET`/`DELETE /api/attendance/review` and `/api/attendance/review.csv` for
officers. Pages: **Mark attendance** and **Events attended** on the profile, attendance
mode on the upload page, and `/members/attendance` with **Attendance Review** in the
account menu.

- **Columns beyond R7.1:** `rsvp_status`, the RSVP when the mark was made, for R8.1. The
  event's title and date come from `member_rsvps`, joined.
- **Multi-day key (R7.2):** the earliest of the member's days with the same title within 6
  days of the day marked. A mark on any day of the group also closes the others, so a key
  that would change (an RSVP to an earlier day added later) can't give a second mark.
- **Checked twice:** the upload page asks `/api/attendance/mine?event=` before the member
  chooses photos, and `/api/photos/create` checks again before `batchCreate`, so a
  refusal adds nothing to the album.
- **The review list** shows removed marks behind **Show removed**, and can show flagged
  marks only. A mark is flagged when the RSVP is now No, removed, unanswered or missing,
  or the event was cancelled.

**Attendee links (R9.2)**, built after phase 5: the event feed looks up profile slugs for
every attendee email in one query (`findSlugsByEmail`), next to the name cache, and each
attendee with a profile carries `slug`. The event dialog links those names. The lookup is
best effort: when it fails, names show unlinked.

## Requirements

### R1. Discord linking is optional

Changed after launch: linking was first required on every member page and API (a **Link
your Discord account** screen, and `403 discord_required`). It is now optional.

1. Signing in gives a member the whole member area, with or without a Discord link.
   Member APIs don't check for one, and no page blocks on it.
2. Members link from **Link Discord** in the account menu, or on their own profile (shown
   where the Discord name would be, while linking is set up and they have no link). The
   link flow returns them to the page they started from, which shows the result once.
3. **Change or unlink.** The account menu offers a linked member **Change Discord account**,
   which runs the link flow again and replaces the link only when it succeeds, and
   **Unlink Discord** (`POST /api/auth/discord/unlink`, back after being removed while
   linking was required). Unlinking leaves the member in the threads they're in (PRD 010,
   R1.5), moves a default profile address back to a generated one (R3.3), keeps an address
   they set, and reloads the page with a notice. Officers can also remove a link by script
   (`npm run discord:unlink -- <email>`).
4. Linking a Discord account that's already linked to another member keeps today's
   behaviour (PRD 010, R1.4): it moves to the new member.
5. A member without a link gets a generated profile address (R3.3), as when
   `discordLinkingEnabled()` is false (local dev, previews without Discord). Linking later
   moves a default address to the Discord username (R3.2).
6. The session `GET` reports the link as `discord.username`. Without one, a member isn't
   added to event threads: linking later adds them to the threads of events they still
   have a Yes or Maybe on (PRD 010, R4.3).

### R2. Profile records

1. Migration `0004_member_profiles` adds `member_profiles`:

   | Column                     | Type        | Notes                                                                   |
   | -------------------------- | ----------- | ----------------------------------------------------------------------- |
   | `id`                       | text, PK    | Stable profile ID: 10 random base32 characters, made once, never reused |
   | `member_email`             | text        | Unique. Normalized email                                                |
   | `google_name`              | text        | The name from the last Google sign-in                                   |
   | `display_name`             | text, null  | The member's chosen name (R4)                                           |
   | `display_name_key`         | text, null  | Lowercase form of `display_name`, **unique**                            |
   | `slug`                     | text        | The current address, **unique** (R3)                                    |
   | `custom_slug`              | boolean     | True when the member chose the slug                                     |
   | `birth_month`              | int, null   | 1–12                                                                    |
   | `birth_day`                | int, null   | 1–31, checked against the month (Feb 29 allowed)                        |
   | `birth_year`               | int, null   | Optional; 1900 to the current year                                      |
   | `created_at`, `updated_at` | timestamptz |                                                                         |

2. `member_profile_changes` records each change for the limits (R2.5) and for history:
   `profile_id`, `field` (`slug` \| `display_name` \| `birthday`), `old_value`,
   `new_value`, `at`.
3. A profile is created, if missing, on the first sign-in after this ships. Its slug comes
   from R3.2. `google_name` is updated on every sign-in.
4. Other tables keep using `member_email` as their key. The profile ID is for addresses
   and for later PRDs (achievements). Adding `profile_id` to existing tables isn't part of
   this PRD.
5. **Change limits.** The limit is per member, across all three fields. A **change
   submission** is a profile save that changes the slug, display name or birthday, however
   many of them it changes. Days are counted in America/New_York.
   - A member has **3** submissions. They can use them on the same day or on different
     days.
   - When the third is used, submissions are closed until **7 days after the day of the
     third**. Then the member has 3 again. For example, a member who saves on the 1st,
     the 3rd and the 4th can next save on the 11th.
   - A submission while closed is refused with `429 change_limited` and the date
     submissions reopen.
   - The count is worked out from `member_profile_changes`: submissions since the last
     reopening, which is 7 days after the day of the last third submission.

   Setting a field that was empty doesn't count as a submission, and nor does an automatic
   slug change (R3.4). Clearing a field does count.

### R3. Addresses (slugs)

1. A profile is at `/members/u/<slug>`. `/members/u/me` redirects to the signed-in
   member's own profile.
2. **Default slug:** the Discord username, lowercased. If another member has it, add
   `-2`, `-3` and so on.
3. Without Discord (R1.5), the default is `member-<profile id>`.
4. **Following Discord:** when a member without a custom slug links or relinks, or the
   username they link with has changed, the slug becomes the new username (R3.2). The old
   address stops working, which is accepted.
5. **Custom slug:** 3–32 characters, lowercase `a–z`, `0–9`, `-`, `_` and `.`, starting
   and ending with a letter or digit, and no two punctuation characters in a row. The
   input is lowercased before it's checked.
   - Reserved: `me`, `edit`, `new`, `admin`, `officers`, `settings`, and any
     `member-` prefix.
   - It must not match any other member's current slug **or Discord username**, so a
     member can't claim the address another member's Discord name would give them.
6. Clearing a custom slug goes back to the default (R3.2).
7. An unknown slug shows "No member at this address" with a link to the member's own
   profile. It doesn't hint at whether the slug used to exist.

### R4. Display name

1. **Normalizing:** trim, replace any run of whitespace (Unicode `\s`, including
   non-breaking spaces) with one space, and apply Unicode NFC. Then 2–60 characters, with
   no control characters, and not only punctuation.
2. **Unique:** `display_name_key` is the normalized name, lowercased with
   `toLocaleLowerCase('en-US')`, and has a unique index, so two members can't take the
   same display name, even at the same moment. A clash returns `409 name_taken`.
   - Only display names are compared. A display name may match another member's Google
     name, and two members' Google names may match each other.
3. **The effective name** is `display_name ?? google_name`. A new
   `memberName(email)` lookup in Neon returns it, and is used wherever `session.name` is
   used today:
   - the attendee `displayName` written on RSVP;
   - the Redis `member-name:<email>` cache;
   - `late_rsvp_changes.member_name` and `photo_uploads.member_name`;
   - the "Uploaded by …" line in photo descriptions;
   - the userbar.
4. The session cookie's `n` carries the effective name. Saving a display name reissues the
   cookie. The periodic group check (`checkedAt`) also refreshes the name, so changes made
   on another device show up. `displayNameFor` keeps its order: Google keeps the name the
   site writes, for Gmail accounts too (probe 1), so `attendee.displayName` is our name.
5. **Rewriting RSVPs.** After a rename, a background job lists the GBVA Events calendar
   from now to the end of the sync window (120 days ahead, like the sync) and renames
   the member on every event they're a guest on under another name. It lists the
   calendar rather than reading `member_rsvps` (R6), which starts empty and so would
   miss every RSVP made before phase 3 shipped. Google ignores a changed
   `displayName` on an attendee already on the event, by PATCH or PUT (probe 2), so
   each rename is **two writes**, both with `sendUpdates=none`:
   1. PATCH the attendee list without the member;
   2. PATCH it again with the member's attendee object put back, unchanged except for the
      new `displayName`, so `responseStatus`, `comment` and `additionalGuests` are kept.

   The probe showed this sends no email to anyone and leaves the event on the member's
   calendar with their answer.
   - Each event is done under its own hold of the RSVP sync lock, so the sync never sees
     the member removed, and the removal is never recorded as an RSVP change or a late
     change. RSVPs and the sync can run between events.
   - If the second write fails, it's retried 3 more times, working from a fresh copy of
     the event after an ETag conflict. If it still fails, the job logs an error naming
     the event, the member and the answer to put back, and records the member's attendee
     entry in `member_rename_repairs`. This is the one case where a failed write takes the
     member off an event.
   - **The daily cron** (`/api/cron/renew-watch`) puts recorded members back, oldest
     first, one write each under the sync lock with `sendUpdates=none`, using the
     member's current name. A repair is closed when the member is back (`readded`), is
     already on the event again (`already_back`, for example after a new RSVP), or the
     event is cancelled or deleted (`gone`) or over (`past`). After 7 failed days it's
     closed as `gave_up` with an error naming the answer to put back by hand. If the
     repair can't be recorded, the job's log says to add the member back by hand.
   - Between the rename and the repair, the sync sees the member gone and then back, and
     records both as RSVP changes from Google. That's acceptable for a rare failure.
   - If the first write fails, nothing has changed, and the event is reported as failed.
   - Events the member answered No to are renamed too, so the name in the guest list
     matches. Past events keep the old name.
   - `mergeAttendee` (`logic.ts`) sets the name only when it adds an attendee, so RSVPs
     made after a rename and before the job finishes keep the old name until the job
     reaches them.

6. Clearing the display name goes back to the Google name, and the same rewrite runs.
7. Records already written (late changes, photo descriptions in Google Photos) keep the
   name they were written with.

### R5. Birthday

1. Entered as month and day, with an optional year. The profile shows month and day only.
   The year is never shown to other members.
2. **No automatic shout-out for now.** Officers post shout-outs by hand from the list
   (R5.3). The list shows each member's Discord username so they can be mentioned.
3. **Officers' birthday list.** `/members/birthdays` for organizers, listing members by
   upcoming birthday: name, Discord username, month and day, and age when the year is
   set. **Today's birthdays** are at the top. Feb 29 birthdays show on Feb 28 in
   non-leap years. A CSV export follows the pattern of `late-changes.csv`.
4. `/members/privacy` gains a paragraph: what the birthday is used for, who sees the year,
   and how to remove it.

### R6. RSVP record

1. Migration `0005_member_rsvps` adds `member_rsvps`. The primary key is
   (`event_id`, `member_email`); each occurrence of a series is its own event. Columns:
   - `status`: `yes` \| `maybe` \| `no` \| `none` \| `removed`. `none` is a guest who
     hasn't answered (Google's `needsAction`), for example one an officer added in Google
     Calendar.
   - `event_title`: without the chapter prefix.
   - `event_start` and `event_end`, as timestamptz. An all-day event is at midnight
     America/New_York.
   - `day_group_title`: for a day of a multi-day event (PRD 017), its normalized base
     title, otherwise null. A key for the whole group would need every day at once, which
     an RSVP doesn't have, so R7.2 groups days by this title and the 6-day rule instead.
   - `cancelled` (default false), `source` (`site` \| `google`) and `updated_at`.
2. Written by upsert:
   - **on the site:** after each instance in `applyRsvp`, alongside
     `recordRsvpSideEffects`;
   - **from Google:** when the sync detects a status change (the `rsvp-status:*`
     comparison), for RSVPs made in Google Calendar.
3. **Keeping events current.** Each sync pass updates the title, times and day group of
   recorded events it lists, in one statement that touches only rows that differ.
   - After the pass, and outside its lock because it calls Google, it looks up recorded
     events in its window that it didn't list, up to 25 per pass.
   - An event that's gone or cancelled is marked `cancelled = true`, and its rows stay.
     One that moved out of the window gets its new times.
   - An event that comes back is un-cancelled by the next pass that lists it.
4. A failed write is logged and doesn't fail the RSVP or the sync (PRD 022: log a warning
   and carry on).
5. Index (`member_email`, `event_start`) for the attendance list, and `event_start` for
   the sync's window.

### R7. Marking attendance

1. Migration `0006_event_attendance` adds `event_attendance`: `id`, `member_email`,
   `attendance_key`, `event_id` (the day or occurrence marked), `upload_id` (FK
   `photo_uploads`), `marked_at`, `removed_at`, `removed_by`, `removed_reason`. Unique
   (`member_email`, `attendance_key`) among rows where `removed_at` is null.
2. **Per event:** for a multi-day event, `attendance_key` is the event ID of the group's
   first day. The group is the member's rows with the same `day_group_title` starting
   within 6 days of each other (PRD 017's rule), so a weekend convention counts once. Otherwise it's the event ID, so each occurrence of a
   series counts separately.
3. **Eligible events:** in `member_rsvps`, status `yes` or `maybe`, not cancelled,
   started (PRD 021, R1.3), and started within the last 90 days. Not already marked.
4. **On the profile** (own profile only), **Mark attendance** lists eligible events,
   newest first. Each opens the photo upload page with
   `/members/photos?event=<id>&attendance=1`.
5. In attendance mode, the upload page:
   - says the photo will go to the shared club album, visible to everyone with album
     access, and only an officer can remove it;
   - needs at least one photo, and recommends a selfie or a photo from the event.
6. `/api/photos/create` with `attendance: true` re-checks eligibility (R7.3) on the
   server. After `batchCreate` adds **at least one** photo, it writes the `photo_uploads`
   row and the attendance row **in one statement** (PRD 022, R2.8). If no photo was added,
   no attendance is recorded and the page says so.
7. A member who lost an RSVP (removed or changed to No) after marking keeps the mark.
   Officers can review it (R8).
8. The profile shows **Events attended: N**, counting rows where `removed_at` is null.
9. When photos aren't set up (`photosEnabled()` false), Mark attendance is hidden.

### R8. Officers' review list

1. `/members/attendance` for organizers: attendance marks in the last 90 days, newest
   first, filterable by event and member. Each row shows the member, event, date marked,
   RSVP status at the time, and links to the photos (`productUrl` from
   `photo_upload_items`).
2. Marks whose RSVP is now No or removed are flagged.
3. **Remove** asks for an optional reason and sets `removed_at`, `removed_by` and
   `removed_reason`. The photo stays in the album, and the page says so. The member can
   mark that event again if it's still eligible.
4. CSV export of the same list.

### R9. Getting to profiles

1. The userbar (PRD 011) gets **My profile**, to `/members/u/me`.
2. Attendee names in the event dialog link to that member's profile. The event feed
   includes each attendee's slug, from a lookup by email; an attendee without a profile
   isn't linked.
3. Rate limits: profile saves 20 per member per hour; profile page views aren't limited.

### R10. Profile page

1. **Viewing:** display name, Discord username (with avatar if available), birthday
   month and day if set, and events attended.
2. **Own profile:** an **Edit** button opens a form for slug, display name and birthday.
   The form shows how many submissions are left, or the date they reopen (R2.5).
3. Validation errors are shown next to the field and match the server's codes
   (`name_taken`, `slug_taken`, `slug_invalid`, `change_limited`).
4. Neon unavailable: the page says profiles are unavailable. Sign-in, RSVPs and photos
   keep working with the Google name.

## Acceptance Criteria

- [ ] A member without a linked Discord account can't reach the calendar until they link.
      Unlinking isn't offered, and relinking works.
- [ ] Each member has a profile with a stable ID, at `/members/u/<discord username>`.
- [ ] A custom slug that clashes with another member's slug or Discord username is
      refused.
- [ ] A display name of `"  Peter   Venkman "` saves as `"Peter Venkman"`. A second
      member can't save `"peter venkman"`.
- [ ] After a rename, new RSVPs, future attendee lists, photo descriptions and the userbar
      use the new name.
- [ ] A display name that matches another member's Google name (but not their display
      name) is accepted.
- [ ] A member can save their profile 3 times, on any days. After the third, saves are
      refused until 7 days after that day, with the reopening date shown. Then 3 more are
      allowed.
- [ ] Birthdays appear in the officers' list, with today's at the top. Nothing is posted
      to Discord.
- [ ] An RSVP on the site or in Google Calendar writes `member_rsvps`.
- [ ] A member can mark attendance only for Yes or Maybe events that started in the last
      90 days, only with a photo, and only once per event (a multi-day event counts once).
- [ ] Officers can review and remove marks. The profile count drops when a mark is
      removed.
- [ ] With Neon down, sign-in and RSVPs still work.

## Probe results

Run on 2026-12-27 against "GBVA Events (test)", with three Gmail test accounts, one
Workspace account and a Gmail bystander with no name.

| Step             | What the probe did                                                                                               | Names Google returned                 | Email                            | Calendars                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------- | -------------------------------- | --------------------------------------------------- |
| create           | Created the event with each account named and answered, `sendUpdates=all`                                        | As written, Gmail and Workspace alike | One invitation each, as expected | Event added                                         |
| rename           | PATCH with new names, statuses unchanged, `sendUpdates=none`                                                     | **Old names**, still after 20 s       | None                             | Unchanged                                           |
| rename-put       | The same through `events.update` (PUT)                                                                           | **Old names**                         | None                             | Unchanged                                           |
| rename-readd     | PATCH without the test accounts, then PATCH them back with new names and their statuses, both `sendUpdates=none` | **New names**, statuses kept          | **None**, bystander included     | Event still there, with each account's Yes or Maybe |
| answer in Google | A Gmail account changed its answer to Maybe in Google Calendar                                                   | Site's name kept; status `tentative`  | —                                | —                                                   |

1. **Google keeps the site's `displayName`**, for Gmail accounts too, and keeps it after
   the member answers in Google Calendar. `displayNameFor` doesn't change (R4.4).
2. **An attendee's name can't be changed in place.** Google ignores a new `displayName` on
   an attendee already on the event, by PATCH or PUT. Removing the attendee and adding
   them back, both silent, renames them with no email and no change on their calendar
   (R4.5).

## Notes

- `member_rsvps` had no history when it shipped. The backfill above fills it in from Google
  Calendar's guest lists. Those hold each guest's current answer only, not earlier ones.
- Every migration is additive (PRD 022, R2.4).
- Achievements will read `event_attendance` and use the profile ID.
