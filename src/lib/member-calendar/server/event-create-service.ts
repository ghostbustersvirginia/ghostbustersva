/**
 * Adds a new event to GBVA Events (PRD 019, R3, R4, R5).
 *
 * The image, if any, is uploaded and shared first, then the event is inserted
 * with it attached. An event over several days becomes one event per day,
 * titled with a day suffix, each later day linking to the first (R5).
 *
 * The browser picks the event ID and each day's ID comes from it, so a
 * repeated request gets 409 from Google for the days that already exist; those
 * are used instead of making copies (R3.6). That also lets a retry finish an
 * event whose later days failed. An upload no new day used is trashed (R3.7).
 */
import { dayEventId, planEventDays, MAX_DESCRIPTION_LENGTH } from "../event-draft";
import type { EventCreateRequest } from "../types";
import { memberEnv } from "./env";
import {
  auditEntry,
  buildInsertBody,
  createdFields,
  EditValidationError,
  firstDayLink,
} from "./event-edit";
import {
  discardUpload,
  scheduleBoardRefresh,
  uploadEventImage,
  type ImageUpload,
  type UploadedImage,
} from "./event-edit-service";
import { getCalendarEvent, GoogleApiError, insertEvent, type GoogleEvent } from "./google-api";
import { isOrganizedBy, normalizeEmail, sanitizeDescription } from "./logic";
import { syncPublicAfterSave } from "./public-copy-service";
import { appendEventEdit } from "./store";

const FALLBACK_ORIGIN = "https://ghostbustersva.com";

export interface EventCreateOutcome {
  /** The first day: the event the dialog opens. */
  event: GoogleEvent;
  /** Every day's event, first day first; just `event` for a one-day event. */
  days: GoogleEvent[];
  imageSharing: "not-needed" | "shared" | "failed";
  /** Every day's public copy (PRD 023, R4.5, R5.4). */
  publicCopy: "not-needed" | "updated" | "failed";
}

/** The ID is taken by an event this request didn't make, such as a deleted one. */
export class EventIdTakenError extends Error {}

/** Some days were added and a later one failed; trying again adds the rest (R5.7). */
export class PartialCreateError extends Error {
  constructor(
    public readonly added: number,
    public readonly total: number,
    cause: unknown,
  ) {
    super(`Only ${added} of ${total} days were added.`, { cause });
    this.name = "PartialCreateError";
  }
}

/**
 * After a 409: the event an earlier copy of this request made, or null if the
 * ID belongs to something else (deleted, or not the site's).
 */
async function earlierCopy(calendarId: string, eventId: string): Promise<GoogleEvent | null> {
  const event = await getCalendarEvent(calendarId, eventId);
  if (!event || event.status === "cancelled" || !isOrganizedBy(event, calendarId)) return null;
  return event;
}

/** Each day's insert request, with later days' descriptions linking to the first (R5.3). */
function dayRequests(request: EventCreateRequest): EventCreateRequest[] {
  const days = planEventDays(request.title, request.when);
  const firstId = request.eventId;
  const url = new URL("/members/calendar", memberEnv.siteOrigin() || FALLBACK_ORIGIN);
  url.searchParams.set("event", firstId);
  return days.map((day, i) => {
    const description =
      i === 0
        ? request.description
        : firstDayLink({
            day: i + 1,
            days: days.length,
            firstTitle: days[0].title,
            firstUrl: url.toString(),
          }) + request.description;
    if ((sanitizeDescription(description) ?? "").length > MAX_DESCRIPTION_LENGTH) {
      throw new EditValidationError(
        "The description is too long for Google Calendar with the link to the first day.",
      );
    }
    return {
      ...request,
      eventId: dayEventId(firstId, i),
      title: day.title,
      when: day.when,
      description,
    };
  });
}

export async function createCalendarEvent(input: {
  request: EventCreateRequest;
  creator: { email: string };
  image?: ImageUpload;
}): Promise<EventCreateOutcome> {
  const { request } = input;
  const calendarId = memberEnv.calendarId();
  const creator = normalizeEmail(input.creator.email);
  if (request.image && !input.image) throw new EditValidationError("Choose an image to upload.");

  const requests = dayRequests(request);
  // Named for the first day.
  const upload: UploadedImage | null =
    request.image && input.image
      ? await uploadEventImage(buildInsertBody(requests[0]) as unknown as GoogleEvent, input.image)
      : null;

  const days: GoogleEvent[] = [];
  let inserted = 0;
  for (const [i, dayRequest] of requests.entries()) {
    try {
      const event = await insertEvent(calendarId, buildInsertBody(dayRequest, upload?.hero), {
        supportsAttachments: Boolean(upload),
      });
      days.push(event);
      inserted++;
      await appendEventEdit(
        auditEntry({
          action: "create",
          editor: creator,
          eventId: event.id,
          scope: "single",
          changes: createdFields(dayRequest),
          notified: false,
        }),
      );
      continue;
    } catch (error) {
      const repeat = error instanceof GoogleApiError && error.status === 409;
      const earlier = repeat ? await earlierCopy(calendarId, dayRequest.eventId) : null;
      if (earlier) {
        days.push(earlier);
        continue;
      }
      if (inserted === 0 && upload) await discardUpload(upload);
      if (repeat) throw new EventIdTakenError();
      if (i === 0) throw error;
      throw new PartialCreateError(i, requests.length, error);
    }
  }

  if (inserted === 0) {
    // Every day already existed: a repeated request.
    if (upload) await discardUpload(upload);
    console.info(`[member-calendar] event create repeated event=${request.eventId}`);
    return { event: days[0], days, imageSharing: "not-needed", publicCopy: "not-needed" };
  }
  console.info(
    `[member-calendar] event create event=${request.eventId} days=${requests.length} ` +
      `added=${inserted} fields=${createdFields(request).join(",")} ` +
      `imageSharing=${upload?.sharing ?? "not-needed"}`,
  );
  scheduleBoardRefresh();
  const publicCopy = memberEnv.publicEventsCalendarId()
    ? await syncPublicAfterSave(
        days.map((day) => day.id),
        creator,
      )
    : "not-needed";
  return { event: days[0], days, imageSharing: upload?.sharing ?? "not-needed", publicCopy };
}
