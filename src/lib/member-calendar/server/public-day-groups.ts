/**
 * Public events across a multi-day event's days (PRD 023, R4.5). Turning
 * Public on or off, or changing the public description, on one day applies
 * to every day in its group (PRD 017). Each day keeps its private part and
 * its own public times.
 */
import { composeDescription } from "../public-events";
import { groupDays } from "./day-groups";
import type { GoogleEvent } from "./google-api";
import { getCalendarEvent, listCalendarEvents, patchEvent } from "./google-api";
import { eventStartMs, sanitizeDescription } from "./logic";
import { parsePublicDescription } from "./public-events";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days chain up to 6 days apart, and new events have at most 14 days: list this far each way. */
const GROUP_WINDOW_MS = 20 * DAY_MS;

/** Whether a save changed what the group shares: public or not, and the public text. */
export function sharedPublicChanged(before: GoogleEvent, saved: GoogleEvent): boolean {
  const a = parsePublicDescription(before.description);
  const b = parsePublicDescription(saved.description);
  return a.isPublic !== b.isPublic || (b.isPublic && a.publicHtml !== b.publicHtml);
}

/**
 * The other days' new descriptions, for the days that need one. `saved` is
 * the day the editor saved; `group` is its day group, `saved` included.
 */
export function dayGroupPublicPatches(
  saved: GoogleEvent,
  group: GoogleEvent[],
): { event: GoogleEvent; description: string }[] {
  const source = parsePublicDescription(saved.description);
  const patches: { event: GoogleEvent; description: string }[] = [];
  for (const day of group) {
    if (day.id === saved.id) continue;
    const own = parsePublicDescription(day.description);
    const description =
      sanitizeDescription(
        composeDescription({
          privateHtml: own.privateHtml,
          isPublic: source.isPublic,
          publicHtml: source.isPublic ? source.publicHtml : "",
          publicTimes: source.isPublic ? own.publicTimes : null,
        }),
      ) ?? "";
    if (description !== (sanitizeDescription(day.description) ?? "")) {
      patches.push({ event: day, description });
    }
  }
  return patches;
}

/**
 * After a save (R4.5): copies the public settings to the other days. Best
 * effort: a failed day is logged and left for the editor to fix. Returns how
 * many days were updated.
 */
export async function applyPublicToDayGroup(
  calendarId: string,
  before: GoogleEvent,
  saved: GoogleEvent,
): Promise<number> {
  if (!sharedPublicChanged(before, saved)) return 0;
  const start = eventStartMs(saved);
  if (!Number.isFinite(start)) return 0;
  try {
    const listed = await listCalendarEvents(
      calendarId,
      new Date(start - GROUP_WINDOW_MS).toISOString(),
      new Date(start + GROUP_WINDOW_MS).toISOString(),
    );
    // The listing can lag the save; use the saved copy of this day.
    const events = [saved, ...listed.filter((e) => e.id !== saved.id)];
    const group = groupDays(events).find((days) => days.some((d) => d.id === saved.id));
    if (!group || group.length < 2) return 0;
    let updated = 0;
    for (const { event } of dayGroupPublicPatches(saved, group)) {
      try {
        // Re-read, so the patch is computed from the day as it is now.
        const current = await getCalendarEvent(calendarId, event.id);
        if (!current?.etag) continue;
        const [patch] = dayGroupPublicPatches(saved, [current]);
        if (!patch) continue;
        await patchEvent(calendarId, current.id, current.etag, { description: patch.description });
        updated++;
      } catch (error) {
        console.error(`[member-calendar] public settings for day ${event.id} failed:`, error);
      }
    }
    return updated;
  } catch (error) {
    console.error(`[member-calendar] public settings for ${saved.id}'s other days failed:`, error);
    return 0;
  }
}
