/**
 * Adding linked members to event threads (PRD 010, R4).
 *
 * Adds are idempotent on Discord's side, so repeat RSVPs and several instances
 * of one series are harmless. Every failure is logged with the series key and
 * Discord error code and then skipped (R5.2, R5.3); nothing here throws.
 */
import {
  addThreadMember,
  DiscordErrorCode,
  isDiscordError,
  removeThreadMember,
  unarchiveThread,
} from "./discord";
import { stillGoing } from "./discord-going";
import { getDiscordLink, getMemberSeries } from "./discord-store";
import {
  forgetThreadRecord,
  getThreadRecordsFollowing,
  type ThreadRecord,
} from "./discord-threads";

/** "thread-gone": the thread was deleted in Discord and its record has been dropped. */
export type AddResult = "added" | "not-in-server" | "thread-gone" | "failed";

/** DiscordApiError messages already carry the HTTP status and Discord code (R5.2). */
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Adds a Discord user to the series' thread. An archived thread is reopened and
 * the add tried once more (R4.4). A user who isn't in the server is skipped (R4.5).
 */
export async function addMemberToThread(
  seriesKey: string,
  thread: ThreadRecord,
  discordId: string,
): Promise<AddResult> {
  try {
    try {
      await addThreadMember(thread.threadId, discordId);
    } catch (error) {
      if (!isDiscordError(error, DiscordErrorCode.ThreadArchived)) throw error;
      await unarchiveThread(thread.threadId);
      await addThreadMember(thread.threadId, discordId);
    }
    return "added";
  } catch (error) {
    if (isDiscordError(error, DiscordErrorCode.UnknownChannel)) {
      console.error(`[discord] thread for ${seriesKey} was deleted; dropping its record`);
      await forgetThreadRecord(seriesKey, thread.threadId);
      return "thread-gone";
    }
    if (
      isDiscordError(error, DiscordErrorCode.UnknownMember) ||
      isDiscordError(error, DiscordErrorCode.UnknownUser)
    ) {
      console.error(`[discord] member not in server, skipped thread for ${seriesKey}`);
      return "not-in-server";
    }
    console.error(`[discord] adding member to thread for ${seriesKey} failed: ${describe(error)}`);
    return "failed";
  }
}

/** Adds the member if they've linked Discord; otherwise the backfill picks it up later. */
export async function addLinkedMember(
  email: string,
  seriesKey: string,
  thread: ThreadRecord,
): Promise<AddResult | "not-linked"> {
  const link = await getDiscordLink(email);
  if (!link) return "not-linked";
  return addMemberToThread(seriesKey, thread, link.id);
}

/**
 * Backfill on link (R4.3): adds the member to every existing thread for a series
 * they RSVP'd Yes/Maybe to. One series at a time, so Discord rate limits apply
 * per request as usual. Series without a thread yet are skipped.
 *
 * A series stays tracked after a change to No (D4), so each one is checked in
 * Google first: only a member who still has a Yes or Maybe on it is added,
 * the same check as leaving a thread. If Google can't be read, the member is
 * added, as before the check.
 */
export async function backfillMemberThreads(email: string, discordId: string): Promise<number> {
  const series = await getMemberSeries(email);
  if (series.length === 0) return 0;
  // Days of a multi-day event point at one thread; add to it once (PRD 017, R4.2).
  const found = await getThreadRecordsFollowing(series);
  const threads = new Map([...found.values()].map(({ key, record }) => [key, record]));
  let added = 0;
  for (const [key, thread] of threads) {
    let going = true;
    try {
      going = await stillGoing(key, thread, email);
    } catch (error) {
      console.error(`[discord] couldn't check RSVPs for ${key}; adding the member anyway:`, error);
    }
    if (!going) continue;
    if ((await addMemberToThread(key, thread, discordId)) === "added") added++;
  }
  return added;
}

export type RemoveResult = "removed" | "thread-gone" | "failed";

/**
 * Removes a Discord user from the series' thread (PRD 014, R4.1, R4.3). An
 * archived thread is reopened and the removal tried once more. Someone who
 * already left the thread or the server counts as removed. Nothing here throws.
 */
export async function removeMemberFromThread(
  seriesKey: string,
  thread: ThreadRecord,
  discordId: string,
): Promise<RemoveResult> {
  try {
    try {
      await removeThreadMember(thread.threadId, discordId);
    } catch (error) {
      if (!isDiscordError(error, DiscordErrorCode.ThreadArchived)) throw error;
      await unarchiveThread(thread.threadId);
      await removeThreadMember(thread.threadId, discordId);
    }
    return "removed";
  } catch (error) {
    if (
      isDiscordError(error, DiscordErrorCode.UnknownMember) ||
      isDiscordError(error, DiscordErrorCode.UnknownUser)
    ) {
      return "removed";
    }
    if (isDiscordError(error, DiscordErrorCode.UnknownChannel)) {
      console.error(`[discord] thread for ${seriesKey} was deleted; dropping its record`);
      await forgetThreadRecord(seriesKey, thread.threadId);
      return "thread-gone";
    }
    console.error(
      `[discord] removing member from thread for ${seriesKey} failed: ${describe(error)}`,
    );
    return "failed";
  }
}
