# PRD 017: Multi-Day Event Discord Threads

**Status:** implemented
**Author:** Jonathan Cook
**Date:** 2026-12-14

## Goal

Multi-day events are created as single events with the same title, followed by
"(<weekday>)".

For multi-day events, only one discord thread should be created. The summary of responses
in this thread should indicate the number of respondents of each type for each day of the
event.

## Background

Organizers enter a multi-day event as one Google event per day, for example:

| Event                                               | When (Eastern)               | Created |
| --------------------------------------------------- | ---------------------------- | ------- |
| `Central - Totally Rad Vintage festival (Saturday)` | Sat, Jan 30, 7:00 AM–5:00 PM | Nov 9   |
| `Central - Totally Rad Vintage festival (Sunday)`   | Sun, Jan 31, 9:30 AM–5:00 PM | Dec 13  |

Each day is a one-off event, so its series key (PRD 010) is its own ID and the first
Yes/Maybe RSVP on each day starts a separate thread. The example also shows that:

- days can have different times;
- days are added later, after the first day already has RSVPs and a thread;
- the days share an Apollo link, but PRD 015 only used Apollo links once.

Events entered as a single event spanning several days (Hampton Comicon, Immersecon)
already get one thread and aren't affected.

## Scope

### Included

- Recognising the days of a multi-day event.
- One thread per multi-day event, shared by all its days.
- A live summary with one row per day.
- Automatically merging days that already have separate threads.

### Excluded

- Multi-day events entered as a single spanning event (they already work).
- Recurring series with a day suffix. A series already has one thread.
- No counts and names in the summary (D2).
- Using Apollo links to group days (D1).

## Requirements

### R1. Recognising days

1. A day suffix is a parenthesised label at the end of the title, any case, with optional
   spaces inside the parentheses:
   - full weekday names: `(Saturday)`;
   - short weekday names: `(Mon)`, `(Tue)`, `(Tues)`, `(Wed)`, `(Weds)`, `(Thu)`,
     `(Thur)`, `(Thurs)`, `(Fri)`, `(Sat)`, `(Sun)`;
   - day numbers: `(Day 1)` to `(Day 99)`.
2. The suffix doesn't have to match the actual weekday.
3. The base title is the title without the suffix. Titles are compared case-insensitively,
   with runs of whitespace collapsed and spaces around a chapter dash ignored, so
   `Central - Totally Rad` and `central -totally rad` match.
4. Two one-off events are days of the same event when both have a day suffix, their base
   titles match, and their starts are no more than 6 days apart (D1).
5. Recurring instances and cancelled events are never days.

### R2. The thread key

1. A multi-day event's thread is keyed by the first of its days to get a thread (the
   owner). Its record stays under `discord-thread:{ownerId}`.
2. Every other day stores a pointer, `discord-thread-group:{eventId}` → `{ownerId}`.
   Thread lookups for a day follow its pointer before falling back to its own key.
3. Pointers are written whenever a day is resolved (R3.1), so a day added later joins the
   existing thread.
4. Grouping is never undone automatically. A day whose title is later changed so it no
   longer matches stays on the thread it joined.

### R3. One thread

1. Resolving a day's thread finds its other days by listing the calendar from 6 days
   before to 6 days after its start, and keeps those that match (R1.4). This only happens
   for titles with a day suffix, so other events cost nothing extra.
2. If any day already has a thread (its own record or a pointer), that thread is used and
   pointers are written for the other days. If more than one has a thread, they are
   merged first (R6).
3. Otherwise the first Yes/Maybe RSVP on any day starts the thread, as today (PRD 010,
   R2), keyed by that day.
4. The thread is named with the base title (PRD 010, R2.3 limits still apply). It's
   renamed when the base title changes, not when only a suffix changes.
5. The thread URL is saved on every day's event (PRD 010, R3.1), so each day links to it on
   the member calendar.
6. A lock on the owner's key keeps two RSVPs on different days from starting two threads.

### R4. Thread membership

1. A member with Yes or Maybe on any day is added to the thread.
2. The group's owner key is what's added to the member's `member-series` set, so a member
   who links Discord later is added (PRD 010, R4.3).
3. A member is removed from the thread (PRD 014, R4.1) only when they have no Yes or Maybe
   left on any day.

### R5. Summary

1. The summary has the base title, the date range, the location of the first day, a link
   to the next upcoming day on the member calendar, and one row per day, soonest first:

   ```
   **Central - Totally Rad Vintage festival**
   📅 Sat, Jan 30 – Sun, Jan 31
   📍 Richmond Raceway
   🔗 https://ghostbustersva.com/members/calendar?event=…

   **RSVPs**
   Sat, Jan 30 · 7:00 AM–5:00 PM · ✅ 6 · ❔ 2
   Sun, Jan 31 · 9:30 AM–5:00 PM · ✅ 1 · ❔ 1
   ```

2. Each row has the day, its time (or "All day"), and its Yes and Maybe counts, with the
   same rules as the series rows (PRD 014, R1): a zero Maybe is left out, and a day with
   neither shows "no RSVPs yet".
3. A cancelled day stays in the list struck through, with "cancelled". A day whose event
   was deleted is dropped.
4. Ended days stay in the list. Once every day has ended the RSVPs are replaced by "This
   event has ended."
5. A day's location is shown on its row only when it differs from the first day's.
6. Counts only; no names, and no No counts (D2).

### R6. Merging existing threads

1. When a day is resolved (R3.1) and more than one of its days has a thread, the oldest
   thread (by `createdAt`) is kept. If that thread is an Apollo thread (PRD 015), it's kept
   regardless of age.
2. For each other thread:
   - everyone with Yes or Maybe on any day is added to the kept thread (R4.1);
   - the bot posts "💬 This event's discussion has moved to <#thread>" and archives it,
     as in PRD 015, R2.4. A deleted thread is fine;
   - its record is replaced by a pointer to the owner (R2.2).
3. The kept thread's summary is refreshed, which renders the multi-day summary (R5).
4. Merging runs under the owner's lock and is idempotent: a day that already points at the
   owner is skipped, so retries after a failure finish the job.
5. Resolution, and so merging, happens on a site RSVP and on a Google-side change picked up
   by the webhook sync (PRD 014). Every calendar sync, the webhook's and the daily cron's,
   also sweeps for duplicates:
   1. it groups the events it has already listed (R1.4) whose titles have a day suffix,
      with no extra Google Calendar calls;
   2. it reads every day's thread record and pointer in one Redis `MGET`;
   3. it merges each group where more than one day has its own thread, and writes missing
      pointers for groups that already share one;
   4. it merges at most 5 groups per run, the rest on the next run, so a backlog can't
      run past the function's time limit.

   So duplicates within the sync window (up to 120 days ahead), including any from before this change, are merged
   within a day even if nobody touches them, and a day added later is linked at the next
   sync.

6. Merges are logged with the base title and how many threads and members moved, never
   member emails.

### R7. Change notices

1. Notices follow PRD 014, R5, per day: a day's time or location changing posts
   "🕒 Sun, Jan 31: Time changed: 9:30 AM → 10:00 AM" or the location equivalent.
2. A base title change posts the rename notice once.
3. A day being added posts "📅 Added: Sun, Jan 31, 9:30 AM". A day being cancelled posts
   "❌ Sun, Jan 31 was cancelled". When every day is cancelled, the whole-event
   cancellation notice is posted instead (PRD 014, R5.3).
4. A suffix-only change, such as `(Sat)` → `(Saturday)`, posts nothing.

### R8. Other surfaces

1. The member calendar's thread link (PRD 010, R3.4) and the `#events-calendar` lists
   (PRD 016) follow pointers when an event has no URL of its own, so every day links to
   the shared thread.
2. In the `#events-calendar` lists each day keeps its own row.

## Decisions

| #   | Decision                                                                                                                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Days are grouped by base title and dates within 6 days, not by Apollo link: not every multi-day event has one, and the date window keeps next year's apart.           |
| D2  | Rows show Yes and Maybe only, like the PRD 014 summaries, which leave out No counts and names on purpose.                                                             |
| D3  | Existing duplicate threads merge automatically, when a day is touched or at the daily sweep, rather than with a one-time script, so later duplicates are handled too. |
| D4  | The first day to get a thread owns it, and other days point at it, so adding an earlier day later doesn't move the thread.                                            |
| D5  | Grouping is never undone automatically: splitting a thread would strand its discussion.                                                                               |
| D6  | The 6-day window is fixed, not configurable. Longer events can be entered as one spanning event.                                                                      |
| D7  | Days that get an Apollo link later don't move to the Apollo thread. Only an existing Apollo thread wins a merge (R6.1); PRD 015 stays a one-time pass.                |

## Acceptance Criteria

- [ ] RSVPs on two days of a new multi-day event create one thread, named with the base
      title, and both days link to it.
- [ ] A day added after the thread exists joins it, and the summary gains its row.
- [ ] The summary shows each day's time and Yes/Maybe counts.
- [ ] A member with Yes on one day and No on the other stays in the thread; changing the
      Yes to No removes them.
- [ ] Totally Rad's separate threads, if it has them, merge into one at the next RSVP or
      change on either day, or at the next daily sync at the latest, with the "moved"
      notice in the other thread.
- [ ] The daily sync's sweep merges duplicates without any change to the events, and does
      nothing for groups that already share one thread.
- [ ] Events without a day suffix, single spanning events, and recurring series behave as
      before.
- [x] Unit tests cover suffix parsing, title matching, the date window, owner selection,
      merging, and the multi-day summary.
- [x] `npm run check` passes.

## Notes

- The sweep runs after every sync, not only the daily one, since both share
  `syncRecentEvents`. It costs one Redis `MGET` when nothing needs repair.
- A merge writes the pointer and drops the merged record before posting the "moved" notice,
  so a retry after a Discord failure doesn't merge twice; the notice may then be missing.
- Two keys can already name one thread (PRD 015 pointed both Totally Rad days at its
  Apollo thread). Those are only re-pointed, with no notice or archive.
