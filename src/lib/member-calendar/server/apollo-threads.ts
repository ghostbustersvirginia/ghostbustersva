/**
 * One-time move of event threads onto Apollo's threads (PRD 015).
 *
 * Organizers paste a Discord link to an event's Apollo post into the Google
 * event's description. Apollo starts its thread from that post, so the
 * thread's ID is the post's message ID. These helpers find those links and
 * the members who RSVP'd Yes or Maybe through the member calendar. The
 * side effects live in scripts/apollo-thread-sync.ts.
 */
import type { GoogleEvent } from "./google-api";
import { normalizeEmail, personAttendees } from "./logic";

/** Set once the sync has been applied, so it isn't run twice by accident. */
export const APOLLO_SYNC_MARKER = "apollo-thread-sync:done";

const DISCORD_LINK =
  /https?:\/\/(?:(?:www|ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{17,20})\/(\d{17,20})(?:\/(\d{17,20}))?/gi;

/**
 * Thread IDs from Discord links in `text` that point into `guildId`, without
 * duplicates. A message link (`/channels/guild/channel/message`) names the
 * thread started from that message; a channel link names the thread itself.
 */
export function discordThreadIdsIn(text: string | undefined, guildId: string): string[] {
  if (!text) return [];
  const ids = new Set<string>();
  for (const [, guild, channel, message] of text.matchAll(DISCORD_LINK)) {
    if (guild === guildId) ids.add(message ?? channel);
  }
  return [...ids];
}

export interface ApolloSeriesPlan {
  /** The series key: the master's ID, or a one-off event's own ID. */
  key: string;
  title: string;
  /** Distinct threads linked from the series' upcoming instances. */
  threadIds: string[];
  /** Normalized emails with a Yes or Maybe on any upcoming instance. */
  members: string[];
}

const GOING = new Set(["accepted", "tentative"]);

/**
 * Groups upcoming instances by series and keeps the series whose description
 * links to a Discord thread in `guildId`. Attendees follow the feed's rules:
 * the calendar itself and the group addresses aren't people.
 */
export function planApolloSeries(
  events: GoogleEvent[],
  options: { guildId: string; calendarId: string; excluded: readonly string[] },
): ApolloSeriesPlan[] {
  const bySeries = new Map<
    string,
    { title: string; threadIds: Set<string>; members: Set<string> }
  >();
  for (const event of events) {
    if (event.status === "cancelled") continue;
    const key = event.recurringEventId ?? event.id;
    let entry = bySeries.get(key);
    if (!entry) {
      entry = {
        title: (event.summary ?? "").trim() || "Event",
        threadIds: new Set(),
        members: new Set(),
      };
      bySeries.set(key, entry);
    }
    for (const id of discordThreadIdsIn(event.description, options.guildId)) {
      entry.threadIds.add(id);
    }
    for (const attendee of personAttendees(event, options.calendarId, options.excluded)) {
      if (GOING.has(attendee.responseStatus ?? "")) {
        entry.members.add(normalizeEmail(attendee.email));
      }
    }
  }

  return [...bySeries.entries()]
    .filter(([, entry]) => entry.threadIds.size > 0)
    .map(([key, entry]) => ({
      key,
      title: entry.title,
      threadIds: [...entry.threadIds],
      members: [...entry.members].sort(),
    }));
}

/** Posted in our old thread before it's archived. `<#id>` renders as a link to the thread. */
export function movedNotice(threadId: string): string {
  return `💬 This event's discussion has moved to the Apollo event thread: <#${threadId}>`;
}
