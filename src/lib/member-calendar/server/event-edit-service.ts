/**
 * Saves an edit to a GBVA Events event (PRD 018, R4, R5).
 *
 * Read → conflict check → PATCH with If-Match, re-reading on 412. When the
 * date or time moved, Google clears every RSVP, so a second silent PATCH puts
 * them back (R5.2). Both writes run inside the sync lock, so the webhook sync
 * never sees the cleared RSVPs (R5.3).
 *
 * A new image is uploaded to Drive and shared by link before the lock, so the
 * lock isn't held during the upload, and trashed if the save then fails (R4.8).
 */
import { waitUntil } from "@vercel/functions";
import { sendPersonalEmails } from "../../email";
import type { EventChanges, EventEditField, EventEditRequest, NotifyResult } from "../types";
import { calendarBoardEnabled, refreshCalendarBoard } from "./discord-calendar-board";
import { memberEnv } from "./env";
import { changeLines, notifyEmail, notifyRecipients } from "./event-edit-notify";
import {
  auditEntry,
  buildEventPatch,
  countOwnValues,
  currentValues,
  EditValidationError,
  findConflicts,
  imageFileName,
  restoredAttendees,
} from "./event-edit";
import {
  getCalendarEvent,
  GoogleApiError,
  listEventInstances,
  patchEvent,
  patchEventAttendees,
  shareDriveFileWithLink,
  trashDriveFile,
  uploadDriveFile,
  type GoogleAttachment,
  type GoogleEvent,
} from "./google-api";
import { eventFingerprint, isOrganizedBy, normalizeEmail, statusOf } from "./logic";
import { syncPublicAfterSave } from "./public-copy-service";
import { applyPublicToDayGroup } from "./public-day-groups";
import { REMOVED } from "./records";
import { appendEventEdit, saveFingerprint, withSyncLock } from "./store";

const MAX_ATTEMPTS = 3;
const SERIES_HORIZON_DAYS = 366;
/** A series "Save and notify" emails people going in the next 60 days (R6.3). */
const NOTIFY_HORIZON_DAYS = 60;
const FALLBACK_ORIGIN = "https://ghostbustersva.com";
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
  /** Other days of a multi-day event given the same public settings (PRD 023, R4.5). */
  otherDaysUpdated: number;
  otherDays: string[];
  /** The public copy after the save (PRD 023, R5.4, R5.9). */
  publicCopy: "not-needed" | "updated" | "failed";
  rsvpRestore: "not-needed" | "restored" | "failed";
  imageSharing: "not-needed" | "shared" | "failed";
  notified: NotifyResult | null;
}

/** A checked PNG or JPEG from the request's `image` part. */
export interface ImageUpload {
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg";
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
  newHero: GoogleAttachment | null,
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
        buildEventPatch(request.changes, target, newHero),
        { supportsAttachments: Boolean(request.changes.image) },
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
  fields: ("title" | "location" | "description" | "image")[],
): Promise<Record<string, number>> {
  const calendarId = memberEnv.calendarId();
  const selected = await readOrThrow(calendarId, eventId);
  if (!selected.recurringEventId) return {};
  const master = await readOrThrow(calendarId, selected.recurringEventId);
  const instances = await seriesInstances(calendarId, master.id);
  return Object.fromEntries(
    fields.map((field) => [
      field,
      countOwnValues(master, instances, {
        [field]: field === "image" ? { from: null, to: "set" } : { from: "", to: "" },
      }),
    ]),
  );
}

export interface UploadedImage {
  fileId: string;
  hero: GoogleAttachment;
  sharing: "shared" | "failed";
}

/**
 * Uploads a hero image into the image folder, named for `named` (the event
 * as it will be saved), and shares it by link. Sharing failing doesn't stop
 * the save; the result says so (R4.8). Also used for new events (PRD 019, R3.4).
 */
export async function uploadEventImage(
  named: GoogleEvent,
  image: ImageUpload,
): Promise<UploadedImage> {
  const folderId = memberEnv.eventImagesFolderId();
  if (!folderId) throw new EditValidationError("Image editing isn't set up.");
  const file = await uploadDriveFile(
    folderId,
    imageFileName(named, image.mimeType),
    image.mimeType,
    image.bytes,
  );
  let sharing: "shared" | "failed" = "shared";
  try {
    await shareDriveFileWithLink(file.id);
  } catch (error) {
    sharing = "failed";
    console.error(`[member-calendar] image link sharing failed event=${named.id}:`, error);
  }
  return {
    fileId: file.id,
    hero: {
      fileUrl: file.webViewLink ?? `https://drive.google.com/open?id=${file.id}`,
      title: file.name,
      mimeType: file.mimeType,
    },
    sharing,
  };
}

/** Trashes an upload the save didn't use. Never throws. */
export async function discardUpload(upload: UploadedImage): Promise<void> {
  await trashDriveFile(upload.fileId).catch((error: unknown) =>
    console.error(`[member-calendar] couldn't trash an unused upload:`, error),
  );
}

/** The edit's new image, named for the event as it will be saved. */
async function uploadHero(
  calendarId: string,
  request: EventEditRequest,
  image: ImageUpload,
): Promise<UploadedImage> {
  if (!memberEnv.eventImagesFolderId())
    throw new EditValidationError("Image editing isn't set up.");
  const opened = await readOrThrow(calendarId, request.eventId);
  assertEditable(opened, calendarId);
  return uploadEventImage(
    {
      ...opened,
      summary: request.changes.title?.to.trim() ?? opened.summary,
      start: request.changes.when
        ? (buildEventPatch({ when: request.changes.when }).start as GoogleEvent["start"])
        : opened.start,
    },
    image,
  );
}

export async function applyEventEdit(input: {
  request: EventEditRequest;
  editor: { email: string };
  image?: ImageUpload;
}): Promise<EventEditOutcome> {
  const { request } = input;
  const calendarId = memberEnv.calendarId();
  const editor = normalizeEmail(input.editor.email);
  if (request.changes.image?.to === "set" && !input.image) {
    throw new EditValidationError("Choose an image to upload.");
  }

  const upload =
    request.changes.image?.to === "set" && input.image
      ? await uploadHero(calendarId, request, input.image)
      : null;
  let outcome: EventEditOutcome;
  try {
    outcome = await saveEdit(calendarId, request, editor, upload);
  } catch (error) {
    if (upload) await discardUpload(upload);
    throw error;
  }
  // A change only to the public text has nothing to tell members (PRD 023, R4.6).
  if (request.notify && changeLines(request.changes).length > 0) {
    outcome.notified = await notifyGoing(calendarId, request, outcome.event);
  } else if (request.notify) {
    outcome.notified = { sent: 0, failed: 0, publicOnly: true };
  }
  if (request.changes.title || request.changes.when) scheduleBoardRefresh();
  // The public copy, best effort after the save (PRD 023, R5.4, R5.9).
  if (memberEnv.publicEventsCalendarId()) {
    const saved = outcome.event;
    const ids = [request.eventId, saved.id, ...outcome.otherDays];
    if (saved.recurringEventId) ids.push(saved.recurringEventId);
    outcome.publicCopy = await syncPublicAfterSave([...new Set(ids)], editor);
  }
  return outcome;
}

/**
 * R7.2: the #events-calendar lists show each event's title, date and time, so
 * they're refreshed after a save that changes one, or adds an event (PRD 019,
 * R4.4), once the response is sent. Best effort: a failure is logged, and the
 * daily cron catches up.
 */
export function scheduleBoardRefresh(): void {
  if (!calendarBoardEnabled()) return;
  waitUntil(
    refreshCalendarBoard().catch((error: unknown) => {
      console.error("[member-calendar] calendar board refresh after a save failed:", error);
    }),
  );
}

/**
 * R6.3–R6.6: emails everyone going, one message each. Never throws: the save
 * already happened, so a failure is counted, not raised.
 */
async function notifyGoing(
  calendarId: string,
  request: EventEditRequest,
  saved: GoogleEvent,
): Promise<NotifyResult> {
  try {
    let events = [saved];
    if (request.scope === "series" && saved.recurringEventId) {
      const now = Date.now();
      events = await listEventInstances(
        calendarId,
        saved.recurringEventId,
        new Date(now).toISOString(),
        new Date(now + NOTIFY_HORIZON_DAYS * DAY_MS).toISOString(),
      );
    }
    const recipients = notifyRecipients(events, [
      ...memberEnv.groupAddresses(),
      calendarId,
      memberEnv.delegatedUser(),
    ]);
    const url = new URL("/members/calendar", memberEnv.siteOrigin() || FALLBACK_ORIGIN);
    url.searchParams.set("event", saved.id);
    const values = currentValues(saved);
    const { subject, html } = notifyEmail({
      changes: request.changes,
      title: values.title,
      when: values.when,
      location: values.location,
      url: url.toString(),
      series: request.scope === "series",
    });
    const replyTo = memberEnv.officersEmail();
    const result = await sendPersonalEmails(
      recipients.map((to) => ({ to, replyTo, subject, html })),
    );
    console.info(
      `[member-calendar] event edit notify event=${request.eventId} sent=${result.sent} failed=${result.failed}`,
    );
    return result;
  } catch (error) {
    console.error(`[member-calendar] event edit notify failed event=${request.eventId}:`, error);
    return { sent: 0, failed: 0, error: true };
  }
}

async function saveEdit(
  calendarId: string,
  request: EventEditRequest,
  editor: string,
  upload: UploadedImage | null,
): Promise<EventEditOutcome> {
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
      upload?.hero ?? null,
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
    // Public settings apply to every day of a multi-day event (PRD 023, R4.5).
    const otherDays = request.changes.description
      ? await applyPublicToDayGroup(calendarId, before, saved)
      : [];
    return {
      event,
      replacedOverrides,
      otherDaysUpdated: otherDays.length,
      otherDays,
      rsvpRestore,
      imageSharing: upload?.sharing ?? ("not-needed" as const),
      notified: null,
      publicCopy: "not-needed" as const,
    };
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
      notified: request.notify,
    }),
  );
  console.info(
    `[member-calendar] event edit event=${request.eventId} scope=${request.scope} ` +
      `fields=${Object.keys(request.changes).join(",")} overrides=${outcome.replacedOverrides} ` +
      `rsvpRestore=${outcome.rsvpRestore} imageSharing=${outcome.imageSharing}`,
  );
  return outcome;
}
