/**
 * What a public event's copy on the public calendar should be (PRD 023, R5.2,
 * R5.3, R5.11, R5.13), and how a copy differs from it. Pure: no Google, Blob
 * or Neon. The sync in public-copy-service.ts does the writes.
 */
import { createHash } from "node:crypto";
import { Temporal } from "temporal-polyfill";
import { parseEventTitle } from "../chapters";
import { EVENT_TIME_ZONE } from "../event-draft";
import type { PublicTimes } from "../public-events";
import type { GoogleEvent, GoogleEventDateTime } from "./google-api";
import { heroAttachment, sanitizeDescription } from "./logic";
import { parsePublicDescription } from "./public-events";

/** The prefix a cancelled event's copy gets (R5.5). */
export const CANCELLED_PREFIX = "Cancelled - ";
/** The copy's private link to its event (R5.2). */
export const SOURCE_PROPERTY = "gbvaSourceEventId";
/** The Drive file the copy's image came from, so an unchanged image isn't copied again (R7.3). */
export const IMAGE_FILE_PROPERTY = "gbvaImageFileId";
/** The copy's public image URL, for the later public page (R5.3). */
export const IMAGE_URL_PROPERTY = "gbvaImageUrl";

/** The fields the log names (R8.1). */
export type CopyField = "title" | "time" | "location" | "description" | "image" | "recurrence";

const BASE32HEX = "0123456789abcdefghijklmnopqrstuv";

/**
 * The copy's ID (R5.2): base32hex of a SHA-256 of the private event's ID.
 * Google event IDs take only a–v and 0–9; instance IDs have `_`.
 */
export function copyIdFor(sourceId: string): string {
  const bytes = createHash("sha256").update(sourceId).digest();
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.slice(0, 40);
}

/**
 * The copy of occurrence `instanceId` of a copied series: Google names
 * instances `<series ID>_<original start>`, and the copy has the same rule.
 */
export function copyInstanceId(copySeriesId: string, instanceId: string): string | null {
  const at = instanceId.lastIndexOf("_");
  return at < 0 ? null : `${copySeriesId}${instanceId.slice(at)}`;
}

/** Whether an event is public: marked, and not gauging interest (R2.7, R5.12). */
export function isPublicEvent(event: Pick<GoogleEvent, "summary" | "description">): boolean {
  return parsePublicDescription(event.description, {
    interest: parseEventTitle(event.summary ?? "").interest,
  }).isPublic;
}

/** The copy's title: no chapter prefix (R5.3). */
export function copyTitle(summary: string | undefined): string {
  return parseEventTitle(summary ?? "").title.trim() || (summary ?? "").trim();
}

export function cancelledTitle(title: string): string {
  return title.startsWith(CANCELLED_PREFIX) ? title : `${CANCELLED_PREFIX}${title}`;
}

export function isCancelledTitle(title: string | undefined): boolean {
  return (title ?? "").startsWith(CANCELLED_PREFIX);
}

/* --- Times ---------------------------------------------------------------- */

/** An Eastern wall-clock date-time for a Google date-time with or without an offset. */
function wallClock(value: GoogleEventDateTime): Temporal.PlainDateTime | null {
  if (!value.dateTime) return null;
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.dateTime);
  try {
    if (hasOffset) {
      return Temporal.Instant.from(value.dateTime)
        .toZonedDateTimeISO(EVENT_TIME_ZONE)
        .toPlainDateTime();
    }
    return Temporal.PlainDateTime.from(value.dateTime);
  } catch {
    return null;
  }
}

/**
 * The public times as start and end on the event's own dates (R4.9, R5.3),
 * or null with a reason when they fall outside the event's times (R5.13).
 * An end before the start is the next day, for overnight events.
 */
export function applyPublicTimes(
  start: GoogleEventDateTime,
  end: GoogleEventDateTime,
  times: PublicTimes,
): { start: Temporal.PlainDateTime; end: Temporal.PlainDateTime } | { problem: string } {
  const eventStart = wallClock(start);
  const eventEnd = wallClock(end);
  if (!eventStart || !eventEnd) return { problem: "public times on an all-day event" };
  const on = (time: string) =>
    Temporal.PlainDateTime.from(`${eventStart.toPlainDate().toString()}T${time}`);
  let publicStart = on(times.start);
  let publicEnd = on(times.end);
  if (Temporal.PlainDateTime.compare(publicStart, eventStart) < 0) {
    publicStart = publicStart.add({ days: 1 });
    publicEnd = publicEnd.add({ days: 1 });
  }
  if (Temporal.PlainDateTime.compare(publicEnd, publicStart) <= 0) {
    publicEnd = publicEnd.add({ days: 1 });
  }
  if (
    Temporal.PlainDateTime.compare(publicStart, eventStart) < 0 ||
    Temporal.PlainDateTime.compare(publicEnd, eventEnd) > 0
  ) {
    return { problem: "public times outside the event's times" };
  }
  return { start: publicStart, end: publicEnd };
}

const googleWallClock = (value: Temporal.PlainDateTime): GoogleEventDateTime => ({
  dateTime: value.toString({ smallestUnit: "second" }),
  timeZone: EVENT_TIME_ZONE,
});

/** A Google start or end without the fields Google adds, for the copy. */
function plainTime(value: GoogleEventDateTime | undefined): GoogleEventDateTime {
  if (value?.date) return { date: value.date };
  return { dateTime: value?.dateTime, timeZone: value?.timeZone ?? EVENT_TIME_ZONE };
}

/** A comparable key: the date for all-day times, the instant otherwise. */
export function timeKey(value: GoogleEventDateTime | undefined): string {
  if (!value) return "";
  if (value.date) return `d:${value.date}`;
  if (!value.dateTime) return "";
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value.dateTime);
  try {
    const instant = hasOffset
      ? Temporal.Instant.from(value.dateTime)
      : Temporal.PlainDateTime.from(value.dateTime)
          .toZonedDateTime(value.timeZone ?? EVENT_TIME_ZONE)
          .toInstant();
    return `t:${instant.epochMilliseconds}`;
  } catch {
    return `s:${value.dateTime}`;
  }
}

/* --- The copy ------------------------------------------------------------- */

export interface DesiredCopy {
  id: string;
  sourceId: string;
  summary: string;
  description: string;
  location: string;
  start: GoogleEventDateTime;
  end: GoogleEventDateTime;
  /** The series rule; null for a one-off event or an occurrence. */
  recurrence: string[] | null;
  /** The hero image's Drive file (PRD 009), or null. */
  imageFileId: string | null;
  /** Why hand-typed public times were ignored (R5.13), for the log; else null. */
  timesProblem: string | null;
}

/**
 * The copy a public event should have (R5.3). `copyId` defaults to the
 * event's own; an occurrence of a copied series passes its instance's.
 */
export function desiredCopy(source: GoogleEvent, copyId = copyIdFor(source.id)): DesiredCopy {
  const parts = parsePublicDescription(source.description);
  let start = plainTime(source.start);
  let end = plainTime(source.end);
  let timesProblem = parts.invalidTimes ? `unreadable public times "${parts.invalidTimes}"` : null;
  if (parts.publicTimes && source.start && source.end) {
    const applied = applyPublicTimes(source.start, source.end, parts.publicTimes);
    if ("problem" in applied) {
      timesProblem = applied.problem;
    } else {
      start = googleWallClock(applied.start);
      end = googleWallClock(applied.end);
    }
  }
  return {
    id: copyId,
    sourceId: source.id,
    summary: copyTitle(source.summary),
    description: sanitizeDescription(parts.publicHtml) ?? "",
    location: (source.location ?? "").trim(),
    start,
    end,
    recurrence: source.recurrence?.length ? [...source.recurrence] : null,
    imageFileId: heroAttachment(source)?.fileId ?? null,
    timesProblem,
  };
}

/** The image a copy has: its Drive file and public URL. */
export function copyImage(copy: GoogleEvent): { fileId: string | null; url: string | null } {
  return {
    fileId: copy.extendedProperties?.private?.[IMAGE_FILE_PROPERTY] ?? null,
    url: copy.extendedProperties?.shared?.[IMAGE_URL_PROPERTY] ?? null,
  };
}

/**
 * The fields where `copy` differs from `desired` (R5.7). The title is compared
 * without a Cancelled prefix: restoring is a change of its own (R5.5).
 * `withImage` is false for occurrences, which carry the series' image.
 */
export function copyDiff(desired: DesiredCopy, copy: GoogleEvent, withImage = true): CopyField[] {
  const fields: CopyField[] = [];
  const title = (copy.summary ?? "").replace(CANCELLED_PREFIX, "");
  if (isCancelledTitle(copy.summary) ? title !== desired.summary : copy.summary !== desired.summary)
    fields.push("title");
  if (
    timeKey(copy.start) !== timeKey(desired.start) ||
    timeKey(copy.end) !== timeKey(desired.end)
  ) {
    fields.push("time");
  }
  if ((copy.location ?? "").trim() !== desired.location) fields.push("location");
  if ((sanitizeDescription(copy.description) ?? "") !== desired.description) {
    fields.push("description");
  }
  if (withImage) {
    const image = copyImage(copy);
    if (image.fileId !== desired.imageFileId || (desired.imageFileId && !image.url)) {
      fields.push("image");
    }
  }
  if (
    !copy.recurringEventId &&
    (copy.recurrence ?? []).join("\n") !== (desired.recurrence ?? []).join("\n")
  ) {
    fields.push("recurrence");
  }
  return fields;
}

/** The whole copy, for an insert or a PUT (R5.3). `imageUrl` is the public Blob image. */
export function copyBody(desired: DesiredCopy, imageUrl: string | null): Record<string, unknown> {
  const image =
    desired.imageFileId && imageUrl ? { fileId: desired.imageFileId, url: imageUrl } : null;
  return {
    id: desired.id,
    status: "confirmed",
    summary: desired.summary,
    description: desired.description,
    location: desired.location,
    start: desired.start,
    end: desired.end,
    ...(desired.recurrence ? { recurrence: desired.recurrence } : {}),
    attachments: image
      ? [{ fileUrl: image.url, title: "Event image", mimeType: "image/webp" }]
      : [],
    extendedProperties: {
      private: {
        [SOURCE_PROPERTY]: desired.sourceId,
        ...(image ? { [IMAGE_FILE_PROPERTY]: image.fileId } : {}),
      },
      shared: image ? { [IMAGE_URL_PROPERTY]: image.url } : {},
    },
    guestsCanSeeOtherGuests: false,
    guestsCanInviteOthers: false,
  };
}

/** The PATCH for an occurrence of a copied series: only its own fields. */
export function occurrencePatch(desired: DesiredCopy, cancelled: boolean): Record<string, unknown> {
  return {
    status: "confirmed",
    summary: cancelled ? cancelledTitle(desired.summary) : desired.summary,
    description: desired.description,
    location: desired.location,
    start: desired.start,
    end: desired.end,
  };
}

/* --- Multi-day groups (R5.11) --------------------------------------------- */

/** What a day group shares: public or not, and the public text. */
function sharedKey(event: GoogleEvent): string {
  const parts = parsePublicDescription(event.description);
  return parts.isPublic ? `public:${parts.publicHtml}` : "private";
}

/**
 * The day whose public settings the group takes, when its days disagree:
 * the one updated most recently. Null when they agree.
 */
export function dayGroupWinner(group: GoogleEvent[]): GoogleEvent | null {
  if (new Set(group.map(sharedKey)).size <= 1) return null;
  return [...group].sort((a, b) => Date.parse(b.updated ?? "") - Date.parse(a.updated ?? ""))[0];
}
