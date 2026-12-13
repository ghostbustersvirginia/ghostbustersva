# PRD 016b: Discord Event Message Layout

**Status:** implemented
**Author:** Jonathan Cook
**Date:** 2026-12-12

## Goal

Lay out the [PRD 016](016-discord-event-channel-messages.md) event lists as columns
(Date, Time, Event) using embed fields instead of one line per event in the description,
following the example below.

## Requirements

1. Each event is three inline fields: date (`**12** · _Dec_ · Sat`), time
   (`12:00-4:00 PM`, `11:00 AM-1:00 PM`, `All day`, or `… → Sun, Dec 21` when it ends on a
   later day), and event (`[Title 🔗](calendar link) [💬](thread link)`, plus `· 🔁 N dates`
   for a collapsed series).
2. The first row of each embed carries the column names `📅 Date`, `🕒 Time` and `Event`.
   Later rows have a zero-width-space name, since Discord requires one.
3. An embed holds 25 fields, so at most 8 events. A longer section is split into several
   embeds in the same message, breaking between weeks (Sunday to Saturday) when the next
   week won't fit, and inside a week only when that week alone has more than 8 events.
4. The first embed is titled with the section and its date range and links to the member
   calendar. Later ones are titled by week: `Week of Dec 21`, `Weeks of Dec 21 – Jan 4`,
   or `Week of Dec 21 (cont.)` for the rest of a split week.
5. A message holds 10 embeds and 6,000 characters across them. Events past either limit
   are cut from the end and the last embed says "…and N more on the member calendar".
6. The footer ("Times are Eastern · Updated") and timestamp go on the last embed only.
   The heading above the first message (PRD 016, R3.2) stays.
7. Unicode emoji are used rather than the `:link:` / `:speech_balloon:` shortcodes, which
   Discord only converts when a person types them.
8. The embed color is `4321431`.

## Example

```json
{
  "embeds": [
    {
      "color": 4321431,
      "fields": [
        {
          "name": ":calendar: Date",
          "value": "**12** · _Dec_ · Sat",
          "inline": true
        },
        {
          "name": ":clock: Time",
          "value": "12:00-4:00 PM",
          "inline": true
        },
        {
          "name": "Event",
          "value": "[EVERYONE - GBVA End of the year awards :link:](https://ghostbustersva.com/members/calendar?event= nlfvqo56fqj1qbmvgvhvq5dtig) [:speech_balloon:](https://discord.com/channels/998292963127988284/1578607086181290134/1578607086181290134)",
          "inline": true
        },
        {
          "value": "**13** · _Dec_ · Sat",
          "inline": true
        },
        {
          "value": "12:00-4:00 PM",
          "inline": true
        },
        {
          "value": "[757 - Zayn's Birthday :link:](https://) [:speech_balloon:](about:blank)",
          "inline": true
        }
      ],
      "title": "Next Month"
    }
  ]
}
```
