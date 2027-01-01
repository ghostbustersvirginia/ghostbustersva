/**
 * Whether a member still has a Yes or Maybe on a thread's event (PRD 014,
 * R4.1; PRD 017, R4.3). Read from Google Calendar, the source of truth for
 * RSVPs. Shared by leaving a thread and by the add-on-link backfill.
 */
import type { ThreadRecord } from "./discord-threads";
import { memberEnv } from "./env";
import { getCalendarEvent, listEventInstances } from "./google-api";
import { statusOf } from "./logic";

export const GOING = (status: string) => status === "accepted" || status === "tentative";
/** How far ahead a series is checked for a remaining Yes/Maybe (PRD 014, R4.1). */
const LEAVE_WINDOW_MS = 183 * 24 * 60 * 60 * 1000;

/**
 * Whether the member still has a Yes or Maybe on the series key: on the event
 * itself for a one-off, or on any instance in the next 6 months for a series.
 * Throws if Google can't be read, so nobody is removed on a guess.
 */
export async function hasUpcomingYesMaybe(
  key: string,
  email: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const calendarId = memberEnv.calendarId();
  const event = await getCalendarEvent(calendarId, key);
  if (!event) return false;
  if (!event.recurrence?.length) return GOING(statusOf(event, email, calendarId));
  const instances = await listEventInstances(
    calendarId,
    key,
    new Date(nowMs).toISOString(),
    new Date(nowMs + LEAVE_WINDOW_MS).toISOString(),
  );
  return instances.some((instance) => GOING(statusOf(instance, email, calendarId)));
}

/** A Yes or Maybe on any day of a multi-day event, deleted days aside (PRD 017, R4.3). */
export async function goingOnAnyDay(dayIds: string[], email: string): Promise<boolean> {
  const calendarId = memberEnv.calendarId();
  for (const id of new Set(dayIds)) {
    const day = await getCalendarEvent(calendarId, id);
    if (day && GOING(statusOf(day, email, calendarId))) return true;
  }
  return false;
}

/** Either of the above, whichever fits the thread. Throws if Google can't be read. */
export function stillGoing(key: string, thread: ThreadRecord | null, email: string) {
  const days = thread?.days && thread.days.length > 1 ? thread.days : null;
  return days ? goingOnAnyDay(days, email) : hasUpcomingYesMaybe(key, email);
}
