# PRD 019: Add Events from the Member Calendar

**Status:** implemented
**Author:** Jonathan Cook
**Date:** 2026-12-20

## Goal

Event editors can add a new event to the GBVA Events calendar from the member calendar,
without opening Google Calendar. The form is the event dialog's edit mode (PRD 018) with
blank values, so adding and editing look and work the same.

## Background

- PRD 018 lets members of `GBVA_EVENT_EDITORS_GROUP` edit GBVA Events events in place in
  the event dialog. Its draft model, validation and title building are browser-safe
  (`event-draft.ts`), and the server's validation is pure (`event-edit.ts`), so a create
  form can reuse them (PRD 018, R9).
- The site writes to Google as `calendar-automation@` with domain-wide delegation. An
  event inserted into the GBVA Events calendar is organized by that calendar, so the site
  can edit it and members can RSVP to it like any other.
- Hero images are uploaded to the shared image folder (`EVENT_IMAGES_FOLDER_ID`) and
  shared by link (PRD 018, R4.8).
- A Discord thread is made on an event's first Yes or Maybe (PRD 010, PRD 014), and the
  `#events-calendar` lists are refreshed after title, date or time changes (PRD 018, R7.2).

## Scope

### Included

- A "New event" button in the calendar toolbar for event editors.
- The event dialog in a create mode: chapter, Interest flag, title, date and time
  (including all-day), location, description and hero image.
- An event over several days becomes one event per day, as organizers enter them for
  PRD 017 (R5).
- Saving the event to GBVA Events, then showing it in the dialog and on the calendar.
- An audit record, a rate limit, and protection against creating the same event twice.
- Refreshing `#events-calendar` after a create.

### Excluded

- Clicking a day on the calendar to start a new event.
- Repeating events. Editors create a series in Google Calendar.
- Guests, invitations or announcement emails. Members RSVP on the site as usual.
- Copying an existing event, templates, and deleting events.

## Requirements

### R1. Who can add events

1. The same people who can edit events (PRD 018, R1): members of
   `GBVA_EVENT_EDITORS_GROUP`, checked live on every create.
2. Only editors see "New event". The endpoint refuses everyone else with 403.
3. Adding an image needs `EVENT_IMAGES_FOLDER_ID`, as editing does (PRD 018, R8.1).

### R2. The form

1. "New event" in the toolbar opens the event dialog in create mode, titled "New event"
   for screen readers, with focus in the title.
2. The fields and controls are the edit mode's (PRD 018, R2, R3): chapter, Interest,
   title, Add image, all day, start and end, description and location.
3. Defaults: General chapter, not Interest, empty title, location and description,
   tomorrow from 6:00 to 8:00 PM Eastern.
4. The RSVP section, guest list, Google and Discord links aren't shown.
5. The header has Cancel and "Create event". There is no "Save and notify": no one is
   going yet.
6. Problems aren't shown while the form is fresh. "Create event" is enabled; clicking it
   with a problem shows every problem and moves focus to the first field that has one.
7. Cancel, the close button, Escape and a backdrop click close the dialog, asking first if
   anything was entered (PRD 018, R3.8).

### R3. Creating

1. `POST /api/calendar/event-create`, multipart like the edit endpoint: `event` (JSON)
   and an optional `image` part (PNG or JPEG, at most 4 MB, checked by its first bytes).
2. The JSON holds the full title as saved (with prefixes), the date and time, location,
   description, whether an image is attached, and an event ID made by the browser.
3. The server checks the values with the same rules as an edit (PRD 018, R4.3).
4. The image is uploaded to the image folder and shared by link first, named
   `YYYY-MM-DD <title>.jpg`, then the event is inserted with the image attached.
5. The insert uses `sendUpdates=none`, no guests, and the calendar's default reminders and
   visibility. The description is sanitized to the display allowlist.
6. The browser makes the event ID once per form (32 base32hex characters, as Google
   accepts). If the same request is sent twice, Google answers 409 for the second insert,
   and the server returns the event the first one made. An upload made for the repeat is
   trashed.
7. If the insert fails, the uploaded image is trashed.
8. Rate limit: 20 creates an hour per editor.
9. The response is the new event, normalized for the viewer, and whether the image could
   be shared by link.

### R4. After creating

1. The dialog shows the new event, as members see it, with "Event created." The editor
   can edit it from there.
2. The calendar goes to the event's date and shows it without a reload.
3. If the image couldn't be shared by link, the message says so (PRD 018, R4.8).
4. `#events-calendar` is refreshed after the response, if the board is set up.
5. The audit list gets an entry with `action: "create"`, the editor, the event ID and the
   field names. Edits get `action: "edit"`.

### R5. Multi-day events

1. An event whose dates cover more than one day becomes one event per day, each with the
   form's hours (or all day). A timed event ending at or before its start time (an
   overnight event, such as 8 PM to 2 AM) stays one event.
2. Each day's title ends in a day suffix that PRD 017 recognizes: the weekday, such as
   `(Saturday)`, for events of up to 7 days, where every weekday is different; otherwise
   `(Day 1)`, `(Day 2)` and so on.
3. Every day after the first has a line at the top of its description:
   `Day 2 of 3. First day: <first day's title>`, linking to the first day's event on the
   member calendar.
4. While the dates cover more than one day, the form says what it will create:
   "This adds 3 events, one for each day, with the same hours: (Friday), (Saturday),
   (Sunday). Each later day links to the first."
5. An event can be at most 14 days. A title that already ends in a day suffix is refused
   for a multi-day event, as is one too long once the suffix is added.
6. The first day's ID is the form's; later days add two digits (`…02`, `…03`). A repeated
   request finds the days that exist (R3.6).
7. The image is uploaded once and attached to every day. If a later day fails, the days
   before it stay, and the message says how many were added; "Create event" again adds
   the rest.
8. Each day gets its own audit entry. The dialog opens the first day, and the calendar
   shows every day.

## Implementation Plan

### Phase 1: Server

- Shared validation for edit and create, `parseCreateRequest` and the insert body.
- `insertEvent` in `google-api.ts`, the create service, and the route. The image part
  reader moves to a shared module.
- Tests for the parser, the service and the route.

### Phase 2: Dialog and toolbar

- Create mode in `EventDialog`, "Create event" in `EditActions`, a blank event with the
  defaults, `createEvent` in the client API.
- "New event" in the toolbar, and showing the created event.

### Phase 3: Checks and docs

- Hands-on checks on the test calendar.
- README and `GOOGLE_CALENDAR_SETUP.md` updates.

### Hand checks (2026-12-20)

Multi-day (R5): a Jan 8–10 event, 9 AM–5 PM, with a description and image. The form said
it would add three events. Google had `… Con (Friday)`, `(Saturday)` and `(Sunday)`,
each 9 AM–5 PM with the image; Saturday's and Sunday's descriptions started with
"Day N of 3. First day:" linking to Friday's event. The calendar showed all three, and
the dialog opened Friday with "Event created: 3 events, one for each day."

Earlier:

On the test calendar with a dev server:

- An event with a chapter, Interest, title, time, location, description and image, and an
  all-day event over three days, both made with the keyboard. (That was before R5, so
  the all-day event was saved as one event.) Google had exactly those values, no guests, and the
  calendar as organizer. Both have `action: "create"` audit entries.
- Sending the first request again returned the same event; Google had one copy.
- The fresh form showed no problems. "Create event" with no title showed "Add a title."
  and focused the title. Escape on an empty form closed it and returned focus to
  "New event"; with a title typed it asked first.
- All 19 controls on the form have names.
- After creating, the calendar went to the event's month and the dialog showed it with
  "Event created." and the RSVP buttons. I didn't RSVP, because a Yes sends a Google
  invitation; RSVPs use the existing code, which only needs the calendar as organizer.
- Fixed during the checks: the form and the new event's dialog shared a React key, so
  the form's edit state carried over. The form now has its own key.
- Not changed: an all-day event's date line shows only its first day (`formatEventWhen`),
  for events from Google too.

## Decisions

| #   | Topic        | Decision                                                                                             |
| --- | ------------ | ---------------------------------------------------------------------------------------------------- |
| D1  | Who          | The event editors group, the same as editing.                                                        |
| D2  | Entry point  | A toolbar button only. No day clicks.                                                                |
| D3  | Form         | The dialog's edit mode with blank values, so there is one editor to maintain.                        |
| D4  | Repeating    | One-off events only, and one event per day for multi-day events. Series are made in Google Calendar. |
| D5  | Guests       | None, and no email. Members RSVP on the site.                                                        |
| D6  | Double saves | The browser picks the event ID, so a repeated request finds the first event instead of making two.   |
| D7  | Problems     | Hidden until the first "Create event", then all shown, so a fresh form doesn't open full of errors.  |

## Acceptance Criteria

- [x] An editor sees "New event". Other members don't, and the endpoint refuses them (403).
- [x] Creating an event with a chapter, Interest, title, time, location, description and
      image saves all of them to Google, and the dialog and calendar show it without a
      reload.
- [x] All-day events can be created.
- [x] A multi-day event becomes one event per day with day suffixes, each later day
      linking to the first.
- [x] Sending the same create twice makes one event.
- [x] No email is sent. Members can RSVP to the new event.
- [x] "Create event" with a missing title shows the problem and focuses the title.
- [x] Cancel, Escape and backdrop click ask before discarding, and only when something
      was entered.
- [x] The form works by keyboard alone, and every control has a label.
- [x] Each create adds an audit entry.

## Notes

- Google's event IDs use the characters a–v and 0–9. A UUID's hex digits without dashes
  fit, so `crypto.randomUUID()` makes one.
