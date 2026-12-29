/**
 * After an event ends, a short message in its Discord thread asking for photos
 * (PRD 021), with a link to the upload page for that date. The daily Discord
 * cron runs it, early in the morning Eastern, for events that ended in the
 * last day: each date of a series and each day of a multi-day event gets its
 * own message, in the thread they share.
 *
 * Only events with a thread get one: a thread starts with the first Yes or
 * Maybe. A Redis marker per event keeps a second run from posting twice.
 */
import { postMessage } from "./discord";
import { formatDay } from "./discord-summary";
import { getThreadRecordsFollowing, photoUploadLink, seriesKey } from "./discord-threads";
import { memberEnv } from "./env";
import { listCalendarEvents, type GoogleEvent } from "./google-api";
import { eventEndMs } from "./logic";
import { getRedis } from "./store";

const HOUR = 3_600_000;
/** Events that ended in this window get a message: a day, plus slack for a late cron. */
export const PROMPT_WINDOW_HOURS = 26;
const MARKER_TTL_SECONDS = 14 * 24 * 3600;
const markerKey = (eventId: string) => `discord-photo-prompt:${eventId}`;

export interface PhotoPromptSummary {
  posted: number;
  skipped: number;
  failed: number;
}

/** "📸 Thanks for coming to **Ecto Wash** (Sat, Dec 20)! Share your photos…" */
export function photoPromptMessage(event: GoogleEvent): string {
  const title = (event.summary ?? "").trim() || "the event";
  const day = formatDay(event);
  return (
    `📸 Thanks for coming to **${title}**${day ? ` (${day})` : ""}! ` +
    `Share your photos in the club album: ${photoUploadLink(event.id)}`
  );
}

/** Events that ended in the window and weren't cancelled. */
export function endedInWindow(events: GoogleEvent[], nowMs: number): GoogleEvent[] {
  const from = nowMs - PROMPT_WINDOW_HOURS * HOUR;
  return events.filter((e) => {
    if (e.status === "cancelled") return false;
    const end = eventEndMs(e);
    return Number.isFinite(end) && end > from && end <= nowMs;
  });
}

export async function postPhotoPrompts(nowMs = Date.now()): Promise<PhotoPromptSummary> {
  const summary: PhotoPromptSummary = { posted: 0, skipped: 0, failed: 0 };
  if (!memberEnv.discordEnabled() || !memberEnv.photosEnabled()) return summary;

  const listed = await listCalendarEvents(
    memberEnv.calendarId(),
    // Starts up to two days back cover multi-day and long events ending in the window.
    new Date(nowMs - 2 * 24 * HOUR - PROMPT_WINDOW_HOURS * HOUR).toISOString(),
    new Date(nowMs).toISOString(),
  );
  const ended = endedInWindow(listed, nowMs);
  if (ended.length === 0) return summary;

  const threads = await getThreadRecordsFollowing(ended.map(seriesKey));
  const redis = getRedis();
  for (const event of ended) {
    const thread = threads.get(seriesKey(event));
    if (!thread) {
      summary.skipped++;
      continue;
    }
    // Claimed before posting, so a second run at the same time can't post too.
    if (redis) {
      const claimed = await redis.set(markerKey(event.id), "1", {
        nx: true,
        ex: MARKER_TTL_SECONDS,
      });
      if (claimed !== "OK") {
        summary.skipped++;
        continue;
      }
    }
    try {
      await postMessage(thread.record.threadId, photoPromptMessage(event));
      summary.posted++;
    } catch (error) {
      console.error(`[discord] photo prompt for ${event.id} failed:`, error);
      // Let the next run try again while the event is still in its window.
      await redis?.del(markerKey(event.id)).catch(() => {});
      summary.failed++;
    }
  }
  return summary;
}
