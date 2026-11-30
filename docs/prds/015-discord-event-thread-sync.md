# PRD 015: Discord Event Thread Sync

**Status:** implemented
**Author:** Jonathan Cook
**Date:** 2026-11-30

## Goal

For upcoming events which contain an Apollo Event link, connect the Redis events with the
Apollo threads. Reinvite members to the Apollo event thread where necessary to ensure that
all members who have RSVP'd through the member calendar have been invited to those threads.

Do this only once.

## Background

Apollo, a separate events bot, posts each event in `#gbva-events` and starts a thread from
that post. Since [PRD 010](010-calendar-discord-integration.md), the site's bot also makes
its own thread for an event on the first Yes/Maybe site RSVP. Several events now have two
threads: Apollo's, where people talk, and the bot's, which members who RSVP'd on the site
were added to.

Organizers link an event to its Apollo post by pasting the post's Discord link into the
Google event's description. A thread started from a message has the message's ID, so the
link names the Apollo thread directly.

## Scope

### Included

- A one-time script that, for each upcoming series whose description links to an Apollo
  thread:
  - points the series' Redis thread record and the event's `discordThreadUrl` private
    property at the Apollo thread;
  - posts a "moved" notice in the bot's old thread, if there was one, and archives it;
  - adds every linked member with a Yes or Maybe on an upcoming instance to the Apollo
    thread;
  - refreshes the PRD 014 live summary, which posts it in the Apollo thread.
- A dry run, the default, that reports what would change.

### Excluded

- **Ongoing use of Apollo links** (D1). Events that get an Apollo link after the run still
  get the bot's own thread on their first RSVP, unless the script is run again.
- Deleting the bot's old threads. They're archived, with a pointer to the Apollo thread.
- Removing anyone from the old threads.
- Reading Apollo's own RSVPs, or changing Apollo's posts.

## Requirements

### R1. Finding Apollo links

1. Upcoming means instances from now to 180 days out, the summary's series window.
2. A link is any `discord.com/channels/{guild}/{channel}/{message}` or
   `discord.com/channels/{guild}/{thread}` URL in an instance's description that points
   into `DISCORD_GUILD_ID`. `ptb.`, `canary.` and `discordapp.com` forms count too. The
   thread ID is the message ID, or the channel ID for a direct thread link.
3. Instances are grouped by series key (PRD 010). A series whose instances link to more
   than one thread is skipped and reported, since a series has one thread.
4. The linked thread must exist, be a thread in the server, and not be one of the bot's
   own threads. Otherwise the series is skipped and reported.

### R2. Switching threads

1. If the series' record already names the Apollo thread, it's left as is.
2. Otherwise the record is replaced with `{ threadId, url, createdAt }` for the Apollo
   thread. The replacement has no `messageId`, `contentHash` or `eventSignature`, so the
   first refresh posts a new summary and stores the signature without a change notice.
3. The thread URL is saved on the event (PRD 010, R3.1), so the calendar links to the
   Apollo thread.
4. If the record named the bot's own thread, the bot posts
   "💬 This event's discussion has moved to the Apollo event thread: <#thread>" in it and
   archives it. A deleted old thread is fine.

### R3. Reinviting members

1. Members are the attendees with Yes or Maybe on any upcoming instance of the series,
   with the feed's rules: the calendar itself and the group addresses aren't people.
2. The series is added to each member's `member-series` set, so a member who links
   Discord later is backfilled into the Apollo thread (PRD 010, R4.3).
3. Each linked member is added to the Apollo thread with the existing helper. An archived
   thread is reopened, and someone no longer in the server is skipped (PRD 010, R4.4,
   R4.5).

### R4. Running once

1. `npm run sync:apollo-threads` is a dry run. It prints each series' title, whether it
   would move, and how many Yes/Maybe RSVPs and linked members it has. It changes nothing.
2. `npm run sync:apollo-threads -- --apply` makes the changes, then sets the Redis key
   `apollo-thread-sync:done` with the time and totals.
3. With that key set, `--apply` refuses to run. `--force` overrides it.
4. Output has titles and counts only, never member emails.

## Decisions

| #   | Decision                                                                                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------- |
| D1  | A one-time pass only. Later Apollo links aren't picked up automatically.                                                          |
| D2  | The bot's old thread gets a pointer and is archived, not deleted, so nothing members posted is lost.                              |
| D3  | The live RSVP summary is posted in Apollo threads too. Apollo's post shows Discord RSVPs; the summary shows member calendar ones. |
| D4  | It runs as a local script, like the PRD 012 and 013 probes, with the production settings.                                         |

## Acceptance Criteria

- [x] The dry run lists every upcoming series with an Apollo link and changes nothing.
- [x] After `--apply`, each listed series' record and calendar link name its Apollo thread.
- [x] Every linked member with a Yes or Maybe on an upcoming instance is in the Apollo
      thread.
- [x] Each old bot thread has the "moved" notice and is archived.
- [x] Each Apollo thread has the bot's live RSVP summary.
- [ ] A second `--apply` without `--force` refuses to run.
- [x] Unit tests cover finding links (message, thread, other servers, duplicates) and
      planning (grouping, RSVP rules, conflicting links, cancelled instances).
- [x] `npm run check` passes.

## Notes

The first `--apply` (2026-11-30) moved all 11 series and added 4 members, but every
summary refresh failed: `memberEnv.siteOrigin()` read `import.meta.env.SITE`, which only
exists under Astro/Vite. With that read made safe, `--apply --force` posts the summaries.
The series are already linked by then, so the rerun doesn't post the moved notices again.

The `--force` rerun posted 10 summaries. The 11th failed with `50021`: the bot had added a
member to that Apollo thread, Discord logged that as a system message under the bot's
name, and `findStarterMessageId` (PRD 014, R2.2) took it for the starter. Only default
messages count now, and an edit refused with `50021` is treated like a deleted message
(R2.4). A second `--force` rerun posted the last summary.

Google auth for local scripts uses a Vercel OIDC token. If it has expired, run
`vercel link` so it can be refreshed.
