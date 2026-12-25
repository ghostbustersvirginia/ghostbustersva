/**
 * One Discord thread per multi-day event (PRD 017, R2, R3, R6).
 *
 * Each day is its own Google event. The first day to get a thread owns it
 * (its `discord_threads` row, with every day's ID in `days`); the other days
 * point at it (`discord_thread_pointers`, PRD 022 R5). Resolving a day lists its
 * other days, merges any separate threads they already have into one, and
 * writes the pointers. A lock per base title keeps two days from starting two
 * threads. The sync's sweep does the same for groups nobody has touched.
 */
import { discordThreadIdsIn } from "./apollo-threads";
import {
  chooseKeptThread,
  DAY_WINDOW_MS,
  dayGroupTitle,
  groupDays,
  isDayCandidate,
  sameMultiDay,
  splitDaySuffix,
} from "./day-groups";
import { archiveThread, DiscordErrorCode, isDiscordError, postMessage } from "./discord";
import { addMemberToThread } from "./discord-members";
import { requestThreadRefresh } from "./discord-refresh";
import { addMemberSeries, getDiscordLink } from "./discord-store";
import {
  ensureEventThread,
  forgetThreadRecord,
  getThreadRecords,
  resolveThreadKey,
  resolveThreadKeys,
  saveThreadUrlOnEvent,
  seriesKey,
  setThreadPointers,
  updateThreadRecord,
  type ThreadRecord,
} from "./discord-threads";
import { memberEnv } from "./env";
import { listCalendarEvents, type GoogleEvent } from "./google-api";
import {
  eventEndMs,
  eventStartMs,
  normalizeEmail,
  personAttendees,
  threadUrlFromEvent,
} from "./logic";
import { getDb } from "../../db/client";
import { getRedis, withLock } from "./store";

/** Groups the sweep repairs per sync run (R6.5). */
export const SWEEP_GROUPS_PER_RUN = 5;
const LOCK_WAIT_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const lockKey = (title: string) => `discord-day-group-lock:${title}`;

/** Posted in a merged-away thread before it's archived (R6.2). */
export function mergedNotice(threadId: string): string {
  return `💬 This event's discussion has moved to <#${threadId}>`;
}

interface OwnedThread {
  key: string;
  record: ThreadRecord;
}

export interface DayGroup {
  /** The owner's key, or null if no day has a thread yet. */
  ownerKey: string | null;
  record: ThreadRecord | null;
  days: GoogleEvent[];
}

/** The day's other days: the calendar 6 days either side of its start (R3.1). */
async function listDays(event: GoogleEvent): Promise<GoogleEvent[]> {
  const start = eventStartMs(event);
  const listed = await listCalendarEvents(
    memberEnv.calendarId(),
    new Date(start - DAY_WINDOW_MS).toISOString(),
    new Date(start + DAY_WINDOW_MS + DAY_MS).toISOString(),
  );
  const others = listed.filter((day) => day.id !== event.id && sameMultiDay(event, day));
  return [event, ...others].sort((a, b) => eventStartMs(a) - eventStartMs(b));
}

/** Members with Yes or Maybe on any of the days, normalized (R4.1). */
function goingMembers(days: GoogleEvent[]): string[] {
  const calendarId = memberEnv.calendarId();
  const excluded = memberEnv.groupAddresses();
  const emails = new Set<string>();
  for (const day of days) {
    for (const attendee of personAttendees(day, calendarId, excluded)) {
      if (attendee.responseStatus === "accepted" || attendee.responseStatus === "tentative") {
        emails.add(normalizeEmail(attendee.email));
      }
    }
  }
  return [...emails];
}

function apolloThreadIds(days: GoogleEvent[]): Set<string> {
  const guildId = memberEnv.discordGuildId();
  if (!guildId) return new Set();
  return new Set(days.flatMap((day) => discordThreadIdsIn(day.description, guildId)));
}

/**
 * Moves `other` into `kept` (R6.2): the pointer replaces its record first, so
 * a retry finds the work done; then members are added and the old thread gets
 * the notice and is archived. Returns how many members were added.
 */
async function mergeInto(
  kept: OwnedThread,
  other: OwnedThread,
  days: GoogleEvent[],
): Promise<number> {
  await setThreadPointers(kept.key, [other.key]);
  await forgetThreadRecord(other.key, other.record.threadId);
  // Two keys can name one thread, such as an Apollo thread set by PRD 015.
  if (other.record.threadId === kept.record.threadId) return 0;

  let added = 0;
  for (const email of goingMembers(days)) {
    await addMemberSeries(email, kept.key);
    const link = await getDiscordLink(email);
    if (link && (await addMemberToThread(kept.key, kept.record, link.id)) === "added") added++;
  }
  try {
    await postMessage(other.record.threadId, mergedNotice(kept.record.threadId));
    await archiveThread(other.record.threadId, "Merged into the multi-day event's thread");
  } catch (error) {
    if (!isDiscordError(error, DiscordErrorCode.UnknownChannel)) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[discord] closing merged thread for ${other.key} failed: ${message}`);
    }
  }
  return added;
}

/**
 * Points every day at the owner, lists them in its record, and saves the
 * thread URL on any day that doesn't have it (R2.2, R2.3, R3.5).
 */
async function linkDays(
  ownerKey: string,
  record: ThreadRecord,
  days: GoogleEvent[],
  /** Days of merged-away threads outside the listing; they already point here. */
  extraIds: string[] = [],
): Promise<ThreadRecord> {
  const ids = days.map((day) => day.id);
  await setThreadPointers(ownerKey, ids);
  const all = [...new Set([ownerKey, ...(record.days ?? []), ...extraIds, ...ids])];
  const updated =
    all.length === (record.days ?? []).length && all.every((id) => record.days?.includes(id))
      ? record
      : ((await updateThreadRecord(ownerKey, record.threadId, { days: all })) ?? record);
  for (const day of days) {
    if (threadUrlFromEvent(day) !== updated.url) await saveThreadUrlOnEvent(day.id, updated.url);
  }
  return updated;
}

/**
 * Finds the day's group and its thread, merging separate threads into one
 * (R3.2, R6). Callers hold the group's lock. `knownDays` skips the listing.
 */
export async function resolveDayGroup(
  event: GoogleEvent,
  knownDays?: GoogleEvent[],
): Promise<DayGroup> {
  const days = knownDays ?? (await listDays(event));
  const owners = await resolveThreadKeys(days.map((day) => day.id));
  const records = await getThreadRecords([...new Set(owners.values())]);
  const threads: OwnedThread[] = [...records].map(([key, record]) => ({ key, record }));
  if (threads.length === 0) return { ownerKey: null, record: null, days };

  const kept = chooseKeptThread(
    threads.map((t) => ({ ...t, threadId: t.record.threadId, createdAt: t.record.createdAt })),
    apolloThreadIds(days),
  );
  const others = threads.filter((t) => t.key !== kept.key);
  if (others.length > 0) {
    let added = 0;
    for (const other of others) added += await mergeInto(kept, other, days);
    const title = splitDaySuffix(event.summary)?.base ?? "Event";
    // Titles and counts only, never emails (R6.6).
    console.log(
      `[discord] merged ${others.length} thread(s) for "${title}" into ${kept.key}; added ${added} member(s)`,
    );
  }
  const extraIds = others.flatMap((other) => other.record.days ?? [other.key]);
  const record = await linkDays(kept.key, kept.record, days, extraIds);
  return { ownerKey: kept.key, record, days };
}

/** Runs `fn` holding the lock for the day's base title (R3.6). */
function withGroupLock<T>(event: GoogleEvent, fn: () => Promise<T>): Promise<T> {
  return withLock(lockKey(dayGroupTitle(event) ?? event.id), fn, LOCK_WAIT_MS);
}

/**
 * The thread for a day, creating it on the first Yes/Maybe of any day (R3).
 * A new thread is keyed by this day and named with the base title.
 */
async function ensureDayThread(event: GoogleEvent): Promise<OwnedThread | null> {
  return withGroupLock(event, async () => {
    const group = await resolveDayGroup(event);
    if (group.ownerKey && group.record) return { key: group.ownerKey, record: group.record };
    const name = splitDaySuffix(event.summary)?.base;
    const record = await ensureEventThread(event, { key: event.id, name });
    if (!record) return null;
    return { key: event.id, record: await linkDays(event.id, record, group.days) };
  });
}

/**
 * The thread an RSVP on `event` joins, and its key, creating it if needed.
 * Days of a multi-day event share one (PRD 017); anything else keeps its
 * series' thread, following a pointer left by an earlier grouping (R2.4).
 */
export async function ensureThreadFor(event: GoogleEvent): Promise<OwnedThread | null> {
  if (isDayCandidate(event)) {
    try {
      return await ensureDayThread(event);
    } catch (error) {
      console.error(`[discord] resolving the days of ${event.id} failed:`, error);
      return null;
    }
  }
  const key = await resolveThreadKey(seriesKey(event));
  const record = await ensureEventThread(event, { key });
  return record ? { key, record } : null;
}

/* --- Sweep (R6.5) ---------------------------------------------------------- */

/** Whether a group with a thread needs merging, pointers, or its URL saved. */
function needsRepair(
  days: GoogleEvent[],
  owners: Map<string, string>,
  records: Map<string, ThreadRecord>,
): boolean {
  const withThread = new Set(
    days.map((day) => owners.get(day.id)!).filter((key) => records.has(key)),
  );
  if (withThread.size !== 1) return withThread.size > 1;
  const [ownerKey] = withThread;
  const record = records.get(ownerKey)!;
  return days.some(
    (day) =>
      owners.get(day.id) !== ownerKey ||
      !record.days?.includes(day.id) ||
      threadUrlFromEvent(day) !== record.url,
  );
}

/**
 * Repairs up to `limit` upcoming multi-day groups among the sync's listing
 * whose days have separate threads, or aren't all linked to the one they
 * share, then refreshes their summaries. One database read covers every group;
 * groups with no thread yet are left for the first RSVP. Nothing here throws.
 */
export async function sweepDayGroups(
  events: GoogleEvent[],
  nowMs = Date.now(),
  limit = SWEEP_GROUPS_PER_RUN,
): Promise<number> {
  if (!memberEnv.discordEnabled() || !getRedis() || !getDb()) return 0;
  try {
    const groups = groupDays(events.filter((event) => eventEndMs(event) > nowMs)).filter(
      (group) => group.length > 1,
    );
    if (groups.length === 0) return 0;
    const owners = await resolveThreadKeys(groups.flat().map((day) => day.id));
    const records = await getThreadRecords([...new Set(owners.values())]);

    let repaired = 0;
    for (const days of groups) {
      if (repaired >= limit) break;
      if (!needsRepair(days, owners, records)) continue;
      try {
        const group = await withGroupLock(days[0], () => resolveDayGroup(days[0], days));
        if (group.ownerKey) await requestThreadRefresh(group.ownerKey);
        repaired++;
      } catch (error) {
        console.error(`[discord] repairing the days of ${days[0].id} failed:`, error);
      }
    }
    return repaired;
  } catch (error) {
    console.error("[discord] multi-day sweep failed:", error);
    return 0;
  }
}
