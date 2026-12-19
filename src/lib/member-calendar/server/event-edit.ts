/**
 * Pure rules for saving an edited event (PRD 018, R4, R5). No network or
 * storage, so they're easy to test, and a create endpoint can reuse them (R9).
 */
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_LOCATION_LENGTH,
  MAX_TITLE_LENGTH,
  sameWhen,
  whenFromEvent,
  whenProblem,
  whenToGoogle,
} from "../event-draft";
import type {
  EventChanges,
  EventEditField,
  EventEditRequest,
  EventEditScope,
  EventWhen,
  FieldChange,
} from "../types";
import type { GoogleAttendee, GoogleEvent } from "./google-api";
import { normalizeEmail, sanitizeDescription } from "./logic";

export class EditValidationError extends Error {}

const FIELDS: readonly EventEditField[] = ["title", "when", "location", "description"];
const SCOPES: readonly EventEditScope[] = ["single", "series"];

/* --- Parsing the request ------------------------------------------------ */

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function stringChange(value: unknown): FieldChange<string> | null {
  if (!isObject(value) || typeof value.from !== "string" || typeof value.to !== "string") {
    return null;
  }
  return { from: value.from, to: value.to };
}

function parseWhen(value: unknown): EventWhen | null {
  if (!isObject(value)) return null;
  if (
    value.allDay === true &&
    typeof value.startDate === "string" &&
    typeof value.endDate === "string"
  ) {
    return { allDay: true, startDate: value.startDate, endDate: value.endDate };
  }
  if (value.allDay === false && typeof value.start === "string" && typeof value.end === "string") {
    return { allDay: false, start: value.start, end: value.end };
  }
  return null;
}

/** The `edit` JSON part, checked for shape and the rules in R4.3. Throws EditValidationError. */
export function parseEditRequest(input: unknown): EventEditRequest {
  if (!isObject(input) || !isObject(input.changes)) throw new EditValidationError("Bad request.");
  const eventId = typeof input.eventId === "string" ? input.eventId.trim() : "";
  const scope = input.scope ?? "single";
  if (!eventId || !SCOPES.includes(scope as EventEditScope)) {
    throw new EditValidationError("Bad request.");
  }
  const raw = input.changes;
  const unknown = Object.keys(raw).filter((key) => !FIELDS.includes(key as EventEditField));
  if (unknown.length) throw new EditValidationError(`Can't edit ${unknown.join(", ")}.`);

  const changes: EventChanges = {};
  for (const field of ["title", "location", "description"] as const) {
    if (raw[field] === undefined) continue;
    const change = stringChange(raw[field]);
    if (!change) throw new EditValidationError("Bad request.");
    changes[field] = change;
  }
  if (raw.when !== undefined) {
    const when = isObject(raw.when) ? raw.when : {};
    const from = parseWhen(when.from);
    const to = parseWhen(when.to);
    if (!from || !to) throw new EditValidationError("Bad request.");
    changes.when = { from, to };
  }

  const request: EventEditRequest = {
    eventId,
    scope: scope as EventEditScope,
    notify: input.notify === true,
    changes,
  };
  validateEdit(request);
  return request;
}

/** R4.3: what any save must satisfy before Google is called. */
export function validateEdit(request: EventEditRequest): void {
  const { changes, scope } = request;
  if (Object.keys(changes).length === 0) throw new EditValidationError("Nothing to save.");
  if (changes.title) {
    const title = changes.title.to.trim();
    if (!title) throw new EditValidationError("Add a title.");
    if (title.length > MAX_TITLE_LENGTH) {
      throw new EditValidationError(`Keep the title under ${MAX_TITLE_LENGTH} characters.`);
    }
  }
  if (changes.when) {
    if (scope === "series") {
      throw new EditValidationError("A date or time change can only be saved to this event.");
    }
    const problem = whenProblem(changes.when.to);
    if (problem) throw new EditValidationError(problem);
  }
  if (changes.location && changes.location.to.trim().length > MAX_LOCATION_LENGTH) {
    throw new EditValidationError("That location is too long.");
  }
  if (changes.description && changes.description.to.length > MAX_DESCRIPTION_LENGTH) {
    throw new EditValidationError("The description is too long for Google Calendar.");
  }
}

/* --- Conflicts (R4.4) --------------------------------------------------- */

/** An event's editable fields, in the form the editor's `from` values use. */
export function currentValues(event: GoogleEvent) {
  const allDay = Boolean(event.start?.date && !event.start?.dateTime);
  const start = event.start?.dateTime ?? event.start?.date ?? "";
  const end = event.end?.dateTime ?? event.end?.date ?? "";
  return {
    title: (event.summary ?? "").trim(),
    when: start && end ? whenFromEvent(start, end, allDay) : null,
    location: (event.location ?? "").trim(),
    description: sanitizeDescription(event.description) ?? "",
  };
}

/** The changed fields whose value in Google is no longer what the editor started from. */
export function findConflicts(current: GoogleEvent, changes: EventChanges): EventEditField[] {
  const values = currentValues(current);
  const conflicts: EventEditField[] = [];
  if (changes.title && changes.title.from.trim() !== values.title) conflicts.push("title");
  if (changes.when && !(values.when && sameWhen(changes.when.from, values.when))) {
    conflicts.push("when");
  }
  if (changes.location && changes.location.from.trim() !== values.location) {
    conflicts.push("location");
  }
  if (changes.description && changes.description.from !== values.description) {
    conflicts.push("description");
  }
  return conflicts;
}

/* --- The PATCH body (R4.5, R4.7) ---------------------------------------- */

/** Only the changed fields. Never `attendees`; the description is sanitized first. */
export function buildEventPatch(changes: EventChanges): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (changes.title) body.summary = changes.title.to.trim();
  if (changes.location) body.location = changes.location.to.trim();
  if (changes.description) body.description = sanitizeDescription(changes.description.to) ?? "";
  if (changes.when) Object.assign(body, whenToGoogle(changes.when.to));
  return body;
}

/* --- Series (R4.6) ------------------------------------------------------ */

/**
 * How many occurrences have their own value for a changed field, which a
 * series save replaces. Dates and times aren't series edits, so they're not
 * counted.
 */
export function countOwnValues(
  master: GoogleEvent,
  instances: GoogleEvent[],
  changes: EventChanges,
): number {
  const series = currentValues(master);
  return instances.filter((instance) => {
    const own = currentValues(instance);
    return (
      (changes.title && own.title !== series.title) ||
      (changes.location && own.location !== series.location) ||
      (changes.description && own.description !== series.description)
    );
  }).length;
}

/* --- Restoring RSVPs after a time move (R5.2) --------------------------- */

/**
 * Google clears every response when an event's time moves. This puts back
 * each guest's response from `before`, but only for guests now at
 * needsAction, so an answer given since the move is kept. Returns null when
 * nothing needs restoring.
 */
export function restoredAttendees(
  before: GoogleEvent,
  moved: GoogleEvent,
): GoogleAttendee[] | null {
  const previous = new Map(
    (before.attendees ?? []).map((a) => [normalizeEmail(a.email), a.responseStatus]),
  );
  let changed = false;
  const attendees = (moved.attendees ?? []).map((attendee) => {
    const old = previous.get(normalizeEmail(attendee.email));
    if (attendee.responseStatus === "needsAction" && old && old !== "needsAction") {
      changed = true;
      return { ...attendee, responseStatus: old };
    }
    return attendee;
  });
  return changed ? attendees : null;
}

/* --- Audit (R4.12) ------------------------------------------------------ */

export interface EventEditAuditEntry {
  at: string;
  editor: string;
  eventId: string;
  scope: EventEditScope;
  /** Field names only, never values. */
  fields: EventEditField[];
  notified: boolean;
}

export function auditEntry(input: {
  editor: string;
  eventId: string;
  scope: EventEditScope;
  changes: EventChanges;
  notified: boolean;
  now?: Date;
}): EventEditAuditEntry {
  return {
    at: (input.now ?? new Date()).toISOString(),
    editor: normalizeEmail(input.editor),
    eventId: input.eventId,
    scope: input.scope,
    fields: FIELDS.filter((field) => input.changes[field] !== undefined),
    notified: input.notified,
  };
}
