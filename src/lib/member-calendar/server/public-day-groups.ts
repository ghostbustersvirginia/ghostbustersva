/**
 * Public events across a multi-day event's days (PRD 023, R4.5). Turning
 * Public on or off, or changing the public description, on one day applies
 * to every day in its group (PRD 017). Each day keeps its private part and
 * its own public times.
 */
import { composeDescription, PUBLIC_COLOR_ID } from "../public-events";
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
 * effort: a failed day is logged, and the sync settles the group later
 * (R5.11). Returns the IDs of the days updated.
 */
export async function applyPublicToDayGroup(
  calendarId: string,
  before: GoogleEvent,
  saved: GoogleEvent,
): Promise<string[]> {
  if (!sharedPublicChanged(before, saved)) return [];
  const start = eventStartMs(saved);
  if (!Number.isFinite(start)) return [];
  try {
    const listed = await listCalendarEvents(
      calendarId,
      new Date(start - GROUP_WINDOW_MS).toISOString(),
      new Date(start + GROUP_WINDOW_MS).toISOString(),
    );
    // The listing can lag the save; use the saved copy of this day.
    const events = [saved, ...listed.filter((e) => e.id !== saved.id)];
    const group = groupDays(events).find((days) => days.some((d) => d.id === saved.id));
    if (!group || group.length < 2) return [];
    const ids: string[] = [];
    for (const { event } of dayGroupPublicPatches(saved, group)) {
      try {
        // Re-read, so the patch is computed from the day as it is now.
        const current = await getCalendarEvent(calendarId, event.id);
        if (!current?.etag) continue;
        const [patch] = dayGroupPublicPatches(saved, [current]);
        if (!patch) continue;
        const isPublic = parsePublicDescription(patch.description).isPublic;
        await patchEvent(calendarId, current.id, current.etag, {
          description: patch.description,
          // The public colour comes and goes with the marker (R6.4).
          ...(isPublic && current.colorId !== PUBLIC_COLOR_ID ? { colorId: PUBLIC_COLOR_ID } : {}),
          ...(!isPublic && current.colorId === PUBLIC_COLOR_ID ? { colorId: null } : {}),
        });
        ids.push(current.id);
      } catch (error) {
        console.error(`[member-calendar] public settings for day ${event.id} failed:`, error);
      }
    }
    return ids;
  } catch (error) {
    console.error(`[member-calendar] public settings for ${saved.id}'s other days failed:`, error);
    return [];
  }
}
