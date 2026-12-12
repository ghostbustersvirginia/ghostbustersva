# PRD 016: Discord Event Channel Messages

**Status:** implemented
**Author:** Jonathan Cook
**Date:** 2026-12-12

## Goal

It should be possible to trigger the creation and/or editing of three messages in the gbva
discord `#events-calendar` channel (`DISCORD_CALENDAR_CHANNEL_ID`) which list:

1. Upcoming events in the next month
2. Upcoming events after the next month, within the next 6 months
3. Upcoming events after the next six months, within the next year

For each event, include summary information of the date, day-of-week, time, title as well
as link to the gbva member calendar page and discord discussion thread.

Use discord message embedding to present a nice list. Hero images do not need to be shown
in this iteration.

The triggers available should be a link in the user menu when a member is an officer, and
a webhook that can be triggered by a discord bot (GBVA Automation bot).

## Scope

### Included

- Three bot messages in `#events-calendar`, one embed each, created the first time and
  edited in place after that.
- An officer-only "Update Discord Calendar" item in the member calendar's user menu.
- A token-protected webhook for the GBVA Automation bot.
- A daily refresh, so events move between sections as dates pass.

### Excluded

- Hero images (D4).
- RSVP counts. The PRD 014 thread summaries show those.

## Requirements

### R1. Sections

1. The messages read events from the members calendar, from now to one year out, with
   the event feed's rules: cancelled events are left out.
2. An event belongs to the section its start falls in:
   1. **Next month**: now to one calendar month from now. Events that have started and not
      ended are in this section too.
   2. **1–6 months**: one to six calendar months from now.
   3. **6–12 months**: six to twelve calendar months from now.
3. Events are listed soonest first.
4. In sections 2 and 3 a recurring series is listed once, at its first date in that
   section, with how many dates it has there (D2). Section 1 lists every date.
5. An empty section says so; its message is still posted, so the three stay in order.

### R2. Rows

The layout of rows and embeds is in [PRD 016b](016b-discord-event-message-layout.md).

1. Each row has the date and day of week, the time, the title linking to the event on the
   member calendar, and, when the event has one, a link to its Discord thread.
2. Times are Eastern, as in the PRD 014 summaries; the footer says so.
3. The thread is the event's `discordThreadUrl` property, then the series' Redis thread
   record (PRD 010, R3.4).
4. Titles are escaped so Markdown in them can't break the row or its link.
5. Rows past Discord's message limits are dropped from the end and replaced by "…and N
   more on the member calendar", linked (PRD 016b, R5).

### R3. Messages

1. Each message is one section: one or more embeds (PRD 016b) with the section title and
   date range, the rows, a link to the member calendar, and an "Updated" footer. No hero
   images.
2. The first message also has a heading above its embeds, `# 📅 GBVA Member Calendar`,
   linking to `/members/calendar`, without a link preview.
3. The three message IDs, their channel and a hash of each message (without the timestamp) are
   kept in Redis under `discord-calendar-board`.
4. With no record, or a record for another channel, the bot posts three new messages.
5. Otherwise it edits each message whose hash changed and leaves the rest alone.
6. If any of the three was deleted, the bot deletes the others and posts all three again,
   so they stay in order.
7. A Redis lock keeps two triggers from posting at once.
8. Mentions are off. The bot needs View Channel, Send Messages, Embed Links and Read
   Message History in the channel.

### R4. Triggers

1. **User menu.** Officers see "Update Discord Calendar" when the feature is configured.
   It calls `POST /api/calendar/discord-board`, which checks the origin and that the
   session is an officer's, and allows 5 runs per 10 minutes. Progress and the result
   show in the page notice.
2. **Webhook.** `POST /api/discord/calendar-board` with
   `Authorization: Bearer $DISCORD_AUTOMATION_TOKEN`. A missing or wrong token gets 401,
   and an unset token turns the webhook off. It returns JSON with what changed.
3. Both return `{ ok, created, edited, unchanged, events }`. Errors are logged and a
   generic message is returned (PRD 008, R8).
4. The feature is on when `DISCORD_BOT_TOKEN`, `DISCORD_CALENDAR_CHANNEL_ID` and Redis
   are set. Otherwise the menu item is hidden and both routes return 503.
5. **Daily.** A Vercel cron calls `GET /api/cron/discord-calendar` at 10:00 UTC, an hour
   after the PRD 008 sync, with `CRON_SECRET` like the existing cron. Where the feature
   isn't configured it does nothing.

## Decisions

| #   | Decision                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | One message per section. Superseded by PRD 016b: a long section is split into week embeds within its message.                                                        |
| D2  | Later sections show a series once. Weekly meetings would otherwise fill them; a series has one thread, so one row still links everything.                            |
| D3  | Times are formatted text in Eastern rather than Discord `<t:…>` timestamps, which can't show all-day events without a time.                                          |
| D4  | No hero images in this iteration. An embed has one image, so a list can't show one per event.                                                                        |
| D5  | A daily Vercel cron (`crons` in `vercel.json`, like `renew-watch`). Astro bundles every route into one function, so a private Schedules function target doesn't fit. |
| D6  | The webhook uses a shared bearer token. The Automation bot calls it as an HTTP client, so Discord's interaction signatures don't apply.                              |

## Acceptance Criteria

- [ ] The first update posts three messages in `#events-calendar`, in section order.
- [ ] A second update edits them in place, and leaves unchanged ones alone.
- [ ] Deleting one message and updating reposts all three in order.
- [ ] Officers see "Update Discord Calendar"; other members don't, and the route refuses
      them with 403.
- [ ] The webhook works with the token and refuses without it.
- [x] Unit tests cover sections, series collapsing, rows, escaping, truncation, and the
      create / edit / skip / repost paths.
- [x] `npm run check` passes.

## Setup

1. Make sure the bot can View Channel, Send Messages, Embed Links and Read Message History
   in `#events-calendar`. DONE
2. Set `DISCORD_CALENDAR_CHANNEL_ID` and `DISCORD_AUTOMATION_TOKEN` (a long random string,
   for example `openssl rand -hex 32`) in Vercel, and give the token to the Automation bot.
