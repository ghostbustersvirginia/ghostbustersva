/**
 * Event photo uploads (PRD 021): rules and types shared by the browser and the
 * server. No server-only imports here.
 */

export const PHOTO_LIMITS = {
  /** Photos per batch; also Google's batchCreate maximum (R3.3). */
  maxFiles: 50,
  /** Bytes per photo (R3.3). */
  maxBytes: 50 * 1024 * 1024,
  /** The member's note for the whole batch (R3.5). */
  noteMax: 500,
  /** One photo's own caption (R3.7). */
  captionMax: 300,
  /** Google's description limit (R3.6). */
  descriptionMax: 1000,
  /** File names kept in batchCreate and the log. */
  fileNameMax: 255,
} as const;

export const CLUB_TIME_ZONE = "America/New_York";

/** Accepted types by extension, for files whose browser type is missing (HEIC often is). */
const TYPES_BY_EXTENSION: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  heic: "image/heic",
  heif: "image/heif",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};
const ACCEPTED_TYPES = new Set(Object.values(TYPES_BY_EXTENSION));

/** The file input's `accept` (R3.1). */
export const PHOTO_ACCEPT = [
  ...ACCEPTED_TYPES,
  ...Object.keys(TYPES_BY_EXTENSION).map((ext) => `.${ext}`),
].join(",");

/** The photo's MIME type, or null if it isn't a type we accept (R3.2). */
export function photoMimeType(file: { name: string; type: string }): string | null {
  const type = file.type.toLowerCase();
  if (ACCEPTED_TYPES.has(type)) return type;
  if (type && !type.startsWith("image/") && type !== "application/octet-stream") return null;
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  return TYPES_BY_EXTENSION[ext] ?? null;
}

/** Why a chosen file is skipped, or null if it's fine (R3.2, R3.3). */
export function skipReason(file: { name: string; type: string; size: number }): string | null {
  if (!photoMimeType(file)) return "not a supported photo type";
  if (file.size > PHOTO_LIMITS.maxBytes) return "larger than 50 MB";
  if (file.size === 0) return "empty file";
  return null;
}

/** YYYY-MM-DD for `now` in the club's time zone. */
export function clubDateKey(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: CLUB_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Whether uploads are open (R1.3). `start` is an ISO date-time, or YYYY-MM-DD
 * for an all-day event, which opens on its first day in the club's time zone.
 * Uploads never close.
 */
export function photosOpen(start: string | null | undefined, now = new Date()): boolean {
  if (!start) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return start <= clubDateKey(now);
  const ms = Date.parse(start);
  return Number.isFinite(ms) && ms <= now.getTime();
}

/** "Dec 25, 2026", in the club's time zone. */
export function photoDateLabel(start: string): string {
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(start);
  const date = allDay ? new Date(`${start}T12:00:00Z`) : new Date(start);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: allDay ? "UTC" : CLUB_TIME_ZONE,
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

/** Trims, normalizes line breaks and cuts free text to `max`. */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").trim().slice(0, max);
}

/** The member's note for the batch (R3.5). */
export const cleanNote = (note: unknown) => cleanText(note, PHOTO_LIMITS.noteMax);

/** One photo's caption (R3.7). */
export const cleanCaption = (caption: unknown) => cleanText(caption, PHOTO_LIMITS.captionMax);

/**
 * The description saved on each photo (R3.6): the event and date, who uploaded
 * it, the photo's own caption, then the batch note.
 */
export function photoDescription(input: {
  title: string;
  start: string;
  memberName: string;
  note?: string;
  caption?: string;
}): string {
  const lines = [
    `${input.title.trim() || "GBVA event"} — ${photoDateLabel(input.start)}`,
    `Uploaded by ${input.memberName.trim() || "a member"}`,
  ];
  const caption = cleanCaption(input.caption);
  if (caption) lines.push(caption);
  const note = cleanNote(input.note);
  if (note) lines.push(note);
  return lines.join("\n").slice(0, PHOTO_LIMITS.descriptionMax);
}

export interface PhotoCreateItem {
  uploadToken: string;
  fileName: string;
  /** This photo's own caption (R3.7). */
  caption?: string;
}

export interface PhotoCreateRequest {
  eventId: string;
  note?: string;
  items: PhotoCreateItem[];
  /** Mark the member's attendance with this upload (PRD 024, R7.6). */
  attendance?: boolean;
}

export interface PhotoCreateResult {
  uploadToken: string;
  ok: boolean;
  /** Google's message when it wasn't added. */
  message?: string;
}

export interface PhotoCreateResponse {
  ok: true;
  results: PhotoCreateResult[];
  added: number;
  failed: number;
  /** The event's total after this batch (R6.5). */
  total: number;
  /**
   * With `attendance`: "marked", or "not_recorded" when no photo was added or
   * the mark couldn't be written (PRD 024, R7.6).
   */
  attendance?: "marked" | "not_recorded";
}

/** One batch in the upload log (R6.1). */
export interface PhotoUploadLogEntry {
  /** Set when read back from the log; the cursor for older pages (PRD 022, R3.3). */
  id?: number;
  at: string;
  email: string;
  name: string;
  note: string;
  photos: { fileName: string; mediaItemId: string; productUrl: string; caption?: string }[];
  failed: number;
}

/** GET /api/photos/uploads: everyone gets the total; organizers also get entries (R6.4). */
export interface PhotoUploadsResponse {
  ok: true;
  total: number;
  entries?: PhotoUploadLogEntry[];
  /** Organizers only: pass as `before` for older entries; null when there are no more. */
  nextBefore?: number | null;
  albumUrl: string | null;
}
