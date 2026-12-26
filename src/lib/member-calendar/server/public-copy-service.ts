/**
 * The public copy sync (PRD 023, R5–R8): keeps the public calendar's copies in
 * step with the events marked public, colours marked events Sage, copies hero
 * images to the public Blob store, and logs each public calendar write.
 *
 * One pass lists the private calendar's window (cancelled events included,
 * so cancellations show) and the public calendar's copies, then works through
 * the units: a one-off event, a public series with its occurrences, or a lone
 * public occurrence of a series that isn't. Every write is best effort: a
 * failure is logged with the event ID and retried by the next pass.
 */
import {
  appendPublicChanges,
  type PublicChangeEntry,
  type PublicChangeSource,
} from "../../db/logs";
import { PUBLIC_COLOR_ID } from "../public-events";
import { groupDays } from "./day-groups";
import { SYNC_FUTURE_DAYS, SYNC_PAST_DAYS } from "./discord-watch";
import { memberEnv } from "./env";
import {
  deleteEvent,
  getCalendarEvent,
  GoogleApiError,
  insertEvent,
  listAllEvents,
  listEventInstances,
  patchEvent,
  putEvent,
  type GoogleEvent,
} from "./google-api";
import {
  cancelledTitle,
  copyBody,
  copyDiff,
  copyIdFor,
  copyImage,
  copyInstanceId,
  dayGroupWinner,
  desiredCopy,
  isCancelledTitle,
  isPublicEvent,
  occurrencePatch,
  SOURCE_PROPERTY,
  type CopyField,
  type DesiredCopy,
} from "./public-copy";
import { dayGroupPublicPatches } from "./public-day-groups";
import { deletePublicImage, publishImage } from "./public-images";
import { withLock } from "./store";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCK_KEY = "public-events-sync-lock";

export interface PublicSyncOptions {
  /** Who started the pass, for the log (R8.1). */
  source: PublicChangeSource;
  /** The signed-in editor, for `site`. */
  editor?: string | null;
  /** Only the units holding these private events (a site save, R5.4). */
  eventIds?: string[];
  /** The listing window; the sync's own by default (R5.4, R5.8). */
  from?: Date;
  to?: Date;
  /** Also check copies whose event isn't in the window (the daily reconcile, R5.4). */
  reconcile?: boolean;
  /** Plan only: nothing is written or logged (R5.8). */
  dryRun?: boolean;
}

export interface PublicSyncResult {
  /** Whether a public calendar is configured; false means only colours were checked. */
  copying: boolean;
  /** Writes made (or, in a dry run, planned). */
  writes: number;
  failed: number;
  /** One line per write, for the backfill's output. */
  lines: string[];
}

interface Pass {
  privateCal: string;
  publicCal: string | null;
  options: PublicSyncOptions;
  timeMin: string;
  timeMax: string;
  copies: Map<string, GoogleEvent>;
  handled: Set<string>;
  log: PublicChangeEntry[];
  result: PublicSyncResult;
}

/** Runs `write` unless this is a dry run; counts it, and logs a failure with `line`. */
async function write<T>(pass: Pass, line: string, run: () => Promise<T>): Promise<T | null> {
  pass.result.lines.push(line);
  if (pass.options.dryRun) {
    pass.result.writes++;
    return null;
  }
  try {
    const value = await run();
    pass.result.writes++;
    return value;
  } catch (error) {
    pass.result.failed++;
    console.error(`[public-events] ${line} failed:`, error);
    return null;
  }
}

function record(pass: Pass, entry: Omit<PublicChangeEntry, "source" | "editor">): void {
  if (pass.options.dryRun) return;
  pass.log.push({
    ...entry,
    source: pass.options.source,
    editor: pass.options.source === "site" ? (pass.options.editor ?? null) : null,
  });
}

const reportedTimes = new Set<string>();

/* --- Colour (R6) ---------------------------------------------------------- */

async function setColour(pass: Pass, event: GoogleEvent, colorId: string | null): Promise<void> {
  if ((event.colorId ?? null) === colorId || !event.etag) return;
  await write(pass, `${colorId ? "colour" : "clear the colour of"} ${event.id}`, () =>
    patchEvent(pass.privateCal, event.id, event.etag!, { colorId }),
  );
}

/* --- Copies (R5) ---------------------------------------------------------- */

/** Inserts or replaces a whole copy, restoring a deleted one (R5.2). */
async function putCopy(pass: Pass, desired: DesiredCopy, imageUrl: string | null, exists: boolean) {
  const body = copyBody(desired, imageUrl);
  const publicCal = pass.publicCal!;
  if (exists) return putEvent(publicCal, desired.id, body, { supportsAttachments: true });
  try {
    return await insertEvent(publicCal, body, { supportsAttachments: true });
  } catch (error) {
    // A copy deleted earlier keeps its ID (R5.2): bring it back.
    if (error instanceof GoogleApiError && error.status === 409) {
      return putEvent(publicCal, desired.id, body, { supportsAttachments: true });
    }
    throw error;
  }
}

/** The image URL for `desired`, reusing the copy's when its file hasn't changed (R7.3). */
async function imageFor(pass: Pass, desired: DesiredCopy, copy: GoogleEvent | null) {
  if (!desired.imageFileId) return null;
  const current = copy ? copyImage(copy) : null;
  if (current?.url && current.fileId === desired.imageFileId) return current.url;
  if (pass.options.dryRun) return null;
  return publishImage(desired.id, desired.imageFileId);
}

/**
 * Brings one copy in line with its event (R5.3, R5.5, R5.7). Returns whether
 * it's live. `clearColour` false keeps a colour the event has from its series.
 */
async function syncCopy(
  pass: Pass,
  source: GoogleEvent,
  copyId: string,
  clearColour = true,
): Promise<boolean> {
  pass.handled.add(copyId);
  const copy = pass.copies.get(copyId) ?? null;
  const live = copy !== null && copy.status !== "cancelled";

  if (source.status === "cancelled") {
    if (live && !isCancelledTitle(copy.summary)) {
      const title = cancelledTitle(copy.summary ?? "");
      const done = await write(pass, `label ${copyId} cancelled`, () =>
        patchEvent(pass.publicCal!, copyId, null, { summary: title }),
      );
      if (done) record(pass, { eventId: source.id, copyId, action: "cancelled", title });
    }
    return live;
  }

  if (!isPublicEvent(source)) {
    if (live) {
      const done = await write(pass, `unpublish ${copyId} (${copy.summary})`, async () => {
        await deleteEvent(pass.publicCal!, copyId);
        return true;
      });
      if (done) {
        await deletePublicImage(copyImage(copy).url);
        record(pass, {
          eventId: source.id,
          copyId,
          action: "unpublished",
          title: copy.summary ?? "",
        });
      }
      // Off the public calendar, so not the public colour (R6.3).
      if (clearColour && source.colorId === PUBLIC_COLOR_ID) await setColour(pass, source, null);
    }
    return false;
  }

  const desired = desiredCopy(source, copyId);
  if (desired.timesProblem && !reportedTimes.has(source.id)) {
    reportedTimes.add(source.id);
    console.warn(`[public-events] ${source.id}: ${desired.timesProblem}; using the event's times`);
  }

  if (!live) {
    const imageUrl = await imageFor(pass, desired, null);
    const done = await write(pass, `publish ${copyId} (${desired.summary})`, () =>
      putCopy(pass, desired, imageUrl, copy !== null),
    );
    if (done)
      record(pass, { eventId: source.id, copyId, action: "published", title: desired.summary });
    return Boolean(done) || Boolean(pass.options.dryRun);
  }

  const fields = copyDiff(desired, copy);
  const restoring = isCancelledTitle(copy.summary);
  if (fields.length === 0 && !restoring) return true;
  const oldImage = copyImage(copy).url;
  const imageUrl = fields.includes("image") ? await imageFor(pass, desired, copy) : oldImage;
  // An image that still can't be copied isn't a change; the next pass retries it (R7.5).
  const changed = fields.filter((f) => f !== "image" || (imageUrl ?? null) !== (oldImage ?? null));
  if (changed.length === 0 && !restoring) return true;
  const done = await write(pass, `update ${copyId} (${changed.join(", ") || "restore"})`, () =>
    putCopy(pass, desired, imageUrl, true),
  );
  if (done) {
    if (oldImage && oldImage !== imageUrl) await deletePublicImage(oldImage);
    record(pass, {
      eventId: source.id,
      copyId,
      action: restoring ? "restored" : "updated",
      title: desired.summary,
      fields: restoring ? [] : changed,
    });
  }
  return true;
}

/** A public series' occurrences, mirrored on its copy as exceptions (R5.6). */
async function syncOccurrences(
  pass: Pass,
  master: GoogleEvent,
  instances: GoogleEvent[],
): Promise<void> {
  const copyId = copyIdFor(master.id);
  if (pass.options.dryRun && !pass.copies.has(copyId)) return;
  let copies: Map<string, GoogleEvent>;
  try {
    const listed = await listEventInstances(pass.publicCal!, copyId, pass.timeMin, pass.timeMax, {
      showDeleted: true,
    });
    copies = new Map(listed.map((e) => [e.id, e]));
  } catch (error) {
    pass.result.failed++;
    console.error(`[public-events] occurrences of ${copyId} couldn't be listed:`, error);
    return;
  }
  for (const instance of instances) {
    const id = copyInstanceId(copyId, instance.id);
    if (!id) continue;
    const copy = copies.get(id) ?? null;
    const live = copy !== null && copy.status !== "cancelled";
    const when = instance.originalStartTime?.dateTime ?? instance.originalStartTime?.date ?? id;
    const logged = (action: "updated", title: string, fields: string[]) =>
      record(pass, { eventId: instance.id, copyId, action, title, fields: [...fields, when] });

    if (instance.status === "cancelled") {
      if (live && !isCancelledTitle(copy.summary)) {
        const title = cancelledTitle(copy.summary ?? "");
        const done = await write(pass, `label occurrence ${id} cancelled`, () =>
          patchEvent(pass.publicCal!, id, null, { summary: title }),
        );
        if (done) logged("updated", title, ["title"]);
      }
      continue;
    }
    if (!isPublicEvent(instance)) {
      if (live) {
        const done = await write(pass, `remove occurrence ${id}`, async () => {
          await deleteEvent(pass.publicCal!, id);
          return true;
        });
        if (done) logged("updated", copy.summary ?? "", ["time"]);
      }
      continue;
    }
    const desired = desiredCopy(instance, id);
    const fields: CopyField[] = live ? copyDiff(desired, copy, false) : ["time"];
    const restoring = live && isCancelledTitle(copy.summary);
    if (fields.length === 0 && !restoring) continue;
    const done = await write(pass, `update occurrence ${id} (${fields.join(", ")})`, () =>
      patchEvent(pass.publicCal!, id, null, occurrencePatch(desired, false)),
    );
    if (done) logged("updated", desired.summary, restoring ? ["title"] : fields);
  }
}

/* --- Units ---------------------------------------------------------------- */

interface Units {
  oneOffs: GoogleEvent[];
  series: Map<string, GoogleEvent[]>;
}

function unitsOf(events: GoogleEvent[]): Units {
  const units: Units = { oneOffs: [], series: new Map() };
  for (const event of events) {
    if (event.recurringEventId) {
      const list = units.series.get(event.recurringEventId) ?? [];
      list.push(event);
      units.series.set(event.recurringEventId, list);
    } else if (!event.recurrence?.length) {
      units.oneOffs.push(event);
    }
  }
  return units;
}

/** Multi-day groups whose days disagree take the latest day's settings (R5.11). */
async function settleDayGroups(pass: Pass, events: GoogleEvent[]): Promise<void> {
  const live = events.filter((e) => e.status !== "cancelled");
  for (const group of groupDays(live)) {
    if (group.length < 2) continue;
    const winner = dayGroupWinner(group);
    if (!winner) continue;
    for (const { event, description } of dayGroupPublicPatches(winner, group)) {
      if (!event.etag) continue;
      const saved = await write(pass, `copy ${winner.id}'s public settings to ${event.id}`, () =>
        patchEvent(pass.privateCal, event.id, event.etag!, { description }),
      );
      if (saved) Object.assign(event, saved);
      else if (pass.options.dryRun) event.description = description;
    }
  }
}

function wanted(pass: Pass, ids: string[]): boolean {
  const only = pass.options.eventIds;
  return !only || ids.some((id) => only.includes(id));
}

async function runPass(pass: Pass, events: GoogleEvent[]): Promise<void> {
  if (pass.options.source !== "site") await settleDayGroups(pass, events);
  const units = unitsOf(events);

  for (const event of units.oneOffs) {
    if (!wanted(pass, [event.id])) continue;
    if (event.status !== "cancelled") {
      await setColour(
        pass,
        event,
        isPublicEvent(event) ? PUBLIC_COLOR_ID : (event.colorId ?? null),
      );
    }
    if (pass.publicCal) await syncCopy(pass, event, copyIdFor(event.id));
  }

  for (const [masterId, instances] of units.series) {
    if (!wanted(pass, [masterId, ...instances.map((i) => i.id)])) continue;
    const anyPublic = instances.some((i) => i.status !== "cancelled" && isPublicEvent(i));
    const anyCopy =
      pass.copies.has(copyIdFor(masterId)) ||
      instances.some((i) => pass.copies.has(copyIdFor(i.id)));
    if (!anyPublic && !anyCopy) continue;

    let master: GoogleEvent | null;
    try {
      master = await getCalendarEvent(pass.privateCal, masterId, { includeCancelled: true });
    } catch (error) {
      pass.result.failed++;
      console.error(`[public-events] series ${masterId} couldn't be read:`, error);
      continue;
    }
    const masterLive = master !== null && master.status !== "cancelled";
    if (master && masterLive && isPublicEvent(master)) {
      await setColour(pass, master, PUBLIC_COLOR_ID);
      if (!pass.publicCal) continue;
      const live = await syncCopy(pass, master, copyIdFor(masterId));
      if (live) await syncOccurrences(pass, master, instances);
      // A lone occurrence's copy from before the series was public (R5.6).
      for (const instance of instances) {
        const lone = copyIdFor(instance.id);
        if (pass.copies.has(lone)) {
          await syncCopy(pass, { ...instance, description: "", status: "confirmed" }, lone, false);
        }
      }
      continue;
    }

    // The series isn't public: its copy goes, and public occurrences stand alone (R5.6).
    if (!pass.publicCal) {
      for (const i of instances) {
        if (i.status !== "cancelled" && isPublicEvent(i)) await setColour(pass, i, PUBLIC_COLOR_ID);
      }
      continue;
    }
    const seriesCopy = copyIdFor(masterId);
    if (pass.copies.has(seriesCopy)) {
      await syncCopy(pass, master ?? { id: masterId, status: "cancelled" }, seriesCopy);
    }
    for (const instance of instances) {
      if (instance.status !== "cancelled" && isPublicEvent(instance)) {
        await setColour(pass, instance, PUBLIC_COLOR_ID);
      }
      const lone = copyIdFor(instance.id);
      if (instance.status !== "cancelled" || pass.copies.has(lone)) {
        await syncCopy(pass, instance, lone);
      }
    }
  }
}

/**
 * Copies outside this pass (R5.4): an event deleted or cancelled keeps its
 * copy, labelled; one no longer marked loses it. A public event outside the
 * window is left alone (R5.10).
 */
async function reconcile(pass: Pass): Promise<void> {
  for (const [copyId, copy] of pass.copies) {
    if (pass.handled.has(copyId) || copy.status === "cancelled" || copy.recurringEventId) continue;
    const sourceId = copy.extendedProperties?.private?.[SOURCE_PROPERTY];
    if (!sourceId) continue;
    let source: GoogleEvent | null;
    try {
      source = await getCalendarEvent(pass.privateCal, sourceId, { includeCancelled: true });
    } catch (error) {
      pass.result.failed++;
      console.error(`[public-events] ${sourceId} couldn't be read for the reconcile:`, error);
      continue;
    }
    if (!source || source.status === "cancelled") {
      await syncCopy(pass, source ?? { id: sourceId, status: "cancelled" }, copyId);
      continue;
    }
    if (!isPublicEvent(source)) {
      await syncCopy(pass, source, copyId);
      continue;
    }
    // A lone occurrence's copy, now that its whole series is public (R5.6).
    if (source.recurringEventId && copyIdFor(source.id) === copyId) {
      const master = await getCalendarEvent(pass.privateCal, source.recurringEventId).catch(
        () => null,
      );
      if (master && isPublicEvent(master)) {
        await syncCopy(pass, { ...source, description: "" }, copyId, false);
      }
    }
  }
}

/** One pass of the public copy sync. Never throws for a failed write; see `failed`. */
export async function syncPublicEvents(options: PublicSyncOptions): Promise<PublicSyncResult> {
  const now = Date.now();
  const pass: Pass = {
    privateCal: memberEnv.calendarId(),
    publicCal: memberEnv.publicEventsCalendarId(),
    options,
    timeMin: (options.from ?? new Date(now - SYNC_PAST_DAYS * DAY_MS)).toISOString(),
    timeMax: (options.to ?? new Date(now + SYNC_FUTURE_DAYS * DAY_MS)).toISOString(),
    copies: new Map(),
    handled: new Set(),
    log: [],
    result: { copying: false, writes: 0, failed: 0, lines: [] },
  };
  pass.result.copying = pass.publicCal !== null;

  return withLock(
    LOCK_KEY,
    async () => {
      const events = await listAllEvents(pass.privateCal, {
        timeMin: pass.timeMin,
        timeMax: pass.timeMax,
        singleEvents: true,
      });
      // A site save's events may be outside the window.
      for (const id of options.eventIds ?? []) {
        if (events.some((e) => e.id === id || e.recurringEventId === id)) continue;
        const event = await getCalendarEvent(pass.privateCal, id, { includeCancelled: true });
        if (event && !event.recurrence?.length) events.push(event);
      }
      if (pass.publicCal) {
        const copies = await listAllEvents(pass.publicCal, { singleEvents: false });
        pass.copies = new Map(copies.filter((c) => !c.recurringEventId).map((c) => [c.id, c]));
      }
      try {
        await runPass(pass, events);
        if (options.reconcile && pass.publicCal) await reconcile(pass);
      } finally {
        await appendPublicChanges(pass.log);
      }
      if (pass.result.writes > 0 || pass.result.failed > 0) {
        console.info(
          `[public-events] ${options.dryRun ? "planned" : "sync"} source=${options.source} ` +
            `writes=${pass.result.writes} failed=${pass.result.failed}`,
        );
      }
      return pass.result;
    },
    15_000,
  );
}

/**
 * After a site save or create (R5.4, R5.9): the copies for `eventIds`.
 * "failed" when a copy couldn't be written, so the editor hears it'll catch up.
 */
export async function syncPublicAfterSave(
  eventIds: string[],
  editor: string,
): Promise<"not-needed" | "updated" | "failed"> {
  try {
    const result = await syncPublicEvents({ source: "site", editor, eventIds });
    if (result.failed > 0) return "failed";
    return result.writes > 0 ? "updated" : "not-needed";
  } catch (error) {
    console.error(`[public-events] copy after saving ${eventIds.join(",")} failed:`, error);
    return "failed";
  }
}
