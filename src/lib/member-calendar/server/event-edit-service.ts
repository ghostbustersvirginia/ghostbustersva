/**
 * Saves an edit to a GBVA Events event (PRD 018, R4, R5).
 *
 * Read → conflict check → PATCH with If-Match, re-reading on 412. When the
 * date or time moved, Google clears every RSVP, so a second silent PATCH puts
 * them back (R5.2). Both writes run inside the sync lock, so the webhook sync
 * never sees the cleared RSVPs (R5.3).
 */
import type { EventChanges, EventEditField, EventEditRequest } from "../types";
import { memberEnv } from "./env";
import {
  auditEntry,
  buildEventPatch,
  countOwnValues,
  EditValidationError,
  findConflicts,
  restoredAttendees,
} from "./event-edit";
import {
  getCalendarEvent,
  GoogleApiError,
  listEventInstances,
  patchEvent,
  patchEventAttendees,
  type GoogleEvent,
} from "./google-api";
import { eventFingerprint, isOrganizedBy, normalizeEmail, statusOf } from "./logic";
import { REMOVED } from "./records";
import { appendEventEdit, saveFingerprint, withSyncLock } from "./store";

const MAX_ATTEMPTS = 3;
const SERIES_HORIZON_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

export class EventNotFoundError extends Error {}

/** The site can only write events it organizes (R1.5). */
export class EventNotEditableError extends Error {}

/** Someone changed a field the editor changed, after they opened it (R4.4). */
export class EditConflictError extends Error {
  constructor(
    public readonly fields: EventEditField[],
    public readonly current: GoogleEvent,
  ) {
    super(`Edit conflict on ${fields.join(", ")}`);
    this.name = "EditConflictError";
  }
}

export interface EventEditOutcome {
  /** The event the editor opened, as saved. */
  event: GoogleEvent;
  replacedOverrides: number;
  rsvpRestore: "not-needed" | "restored" | "failed";
}

const is412 = (error: unknown) => error instanceof GoogleApiError && error.status === 412;

function assertEditable(event: GoogleEvent, calendarId: string): void {
  if (!isOrganizedBy(event, calendarId)) {
    throw new EventNotEditableError(
      "This event was created on someone's personal calendar. Edit it in Google Calendar.",
    );
  }
}

async function readOrThrow(calendarId: string, eventId: string): Promise<GoogleEvent> {
  const event = await getCalendarEvent(calendarId, eventId);
  if (!event) throw new EventNotFoundError();
  return event;
}

/**
 * The PATCH, retried on 412. Each attempt re-reads the event the editor
 * opened and re-runs the conflict check, so an RSVP landing doesn't fail the
 * save but another editor's change to the same field does.
 */
async function patchWithRetry(
  calendarId: string,
  selected: GoogleEvent,
  request: EventEditRequest,
): Promise<{ before: GoogleEvent; saved: GoogleEvent; replacedOverrides: number }> {
  let opened = selected;
  for (let attempt = 1; ; attempt++) {
    const conflicts = findConflicts(opened, request.changes);
    if (conflicts.length) throw new EditConflictError(conflicts, opened);

    const target =
      request.scope === "series" ? await readOrThrow(calendarId, opened.recurringEventId!) : opened;
    assertEditable(target, calendarId);
    if (!target.etag) throw new GoogleApiError(500, "Event has no etag");

    const replacedOverrides =
      request.scope === "series" ? await overridesReplaced(calendarId, target, request.changes) : 0;
    try {
      const saved = await patchEvent(
        calendarId,
        target.id,
        target.etag,
        buildEventPatch(request.changes),
      );
      return { before: target, saved, replacedOverrides };
    } catch (error) {
      if (!is412(error) || attempt >= MAX_ATTEMPTS) throw error;
      opened = await readOrThrow(calendarId, opened.id);
    }
  }
}

/** The series' occurrences from a month ago to a year ahead (R4.6). */
function seriesInstances(calendarId: string, masterId: string): Promise<GoogleEvent[]> {
  const now = Date.now();
  return listEventInstances(
    calendarId,
    masterId,
    new Date(now - 31 * DAY_MS).toISOString(),
    new Date(now + SERIES_HORIZON_DAYS * DAY_MS).toISOString(),
  );
}

/** Occurrences with their own value for a changed field, which the save replaces. */
async function overridesReplaced(
  calendarId: string,
  master: GoogleEvent,
  changes: EventChanges,
): Promise<number> {
  return countOwnValues(master, await seriesInstances(calendarId, master.id), changes);
}

/**
 * R5.2: puts back the responses Google cleared when the time moved. Only
 * guests now at needsAction get their old answer back. If-Match guards the
 * gap; on 412 it re-reads and recomputes. Never throws: a failure is reported.
 */
async function restoreResponses(
  calendarId: string,
  before: GoogleEvent,
  moved: GoogleEvent,
): Promise<{ result: EventEditOutcome["rsvpRestore"]; event: GoogleEvent }> {
  let current = moved;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const attendees = restoredAttendees(before, current);
    if (!attendees) return { result: attempt === 1 ? "not-needed" : "restored", event: current };
    try {
      if (!current.etag) throw new GoogleApiError(500, "Event has no etag");
      const restored = await patchEventAttendees(calendarId, current.id, current.etag, attendees);
      return { result: "restored", event: restored };
    } catch (error) {
      if (!is412(error) || attempt >= MAX_ATTEMPTS) {
        console.error(`[member-calendar] RSVP restore failed event=${moved.id}:`, error);
        return { result: "failed", event: current };
      }
      const fresh = await getCalendarEvent(calendarId, current.id).catch(() => null);
      if (!fresh) {
        console.error(`[member-calendar] RSVP restore failed event=${moved.id}: re-read failed`);
        return { result: "failed", event: current };
      }
      current = fresh;
    }
  }
  return { result: "failed", event: current };
}

/**
 * For the series choice (R3.7): how many occurrences have their own value for
 * each of these fields, which "All events" would replace.
 */
export async function seriesOwnValues(
  eventId: string,
  fields: ("title" | "location" | "description")[],
): Promise<Record<string, number>> {
  const calendarId = memberEnv.calendarId();
  const selected = await readOrThrow(calendarId, eventId);
  if (!selected.recurringEventId) return {};
  const master = await readOrThrow(calendarId, selected.recurringEventId);
  const instances = await seriesInstances(calendarId, master.id);
  return Object.fromEntries(
    fields.map((field) => [
      field,
      countOwnValues(master, instances, { [field]: { from: "", to: "" } }),
    ]),
  );
}

export async function applyEventEdit(input: {
  request: EventEditRequest;
  editor: { email: string };
}): Promise<EventEditOutcome> {
  const { request } = input;
  const calendarId = memberEnv.calendarId();
  const editor = normalizeEmail(input.editor.email);

  const outcome = await withSyncLock(async () => {
    const selected = await readOrThrow(calendarId, request.eventId);
    if (request.scope === "series" && !selected.recurringEventId) {
      throw new EditValidationError("This event isn't part of a series.");
    }
    assertEditable(selected, calendarId);

    const { before, saved, replacedOverrides } = await patchWithRetry(
      calendarId,
      selected,
      request,
    );

    let event = saved;
    let rsvpRestore: EventEditOutcome["rsvpRestore"] = "not-needed";
    if (request.changes.when) {
      const restore = await restoreResponses(calendarId, before, saved);
      event = restore.event;
      rsvpRestore = restore.result;
    }
    // After a series save, show the occurrence the editor opened.
    if (request.scope === "series") event = await readOrThrow(calendarId, selected.id);
    return { event, replacedOverrides, rsvpRestore };
  }, 15_000);

  // The editor doesn't see "Changed since you RSVP'd" for their own edit (R4.11).
  if (statusOf(outcome.event, editor, calendarId) !== REMOVED) {
    await saveFingerprint(outcome.event.id, editor, eventFingerprint(outcome.event));
  }
  await appendEventEdit(
    auditEntry({
      editor,
      eventId: request.eventId,
      scope: request.scope,
      changes: request.changes,
      notified: false,
    }),
  );
  console.info(
    `[member-calendar] event edit event=${request.eventId} scope=${request.scope} ` +
      `fields=${Object.keys(request.changes).join(",")} overrides=${outcome.replacedOverrides} ` +
      `rsvpRestore=${outcome.rsvpRestore}`,
  );
  return outcome;
}
