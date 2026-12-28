/** Browser-side calls to the member calendar API (PRD 008). */
import type {
  ApiError,
  CalendarBoardResponse,
  CalendarEvent,
  EventCreateRequest,
  EventCreateResponse,
  EventEditConflict,
  EventEditField,
  EventEditRequest,
  EventEditResponse,
  EventsResponse,
  RequestAccessResponse,
  RsvpChoice,
  RsvpResponse,
  RsvpScope,
  SessionState,
  UpdateCalendarResponse,
} from "../../lib/member-calendar/types";
import { splitRange } from "../../lib/member-calendar/filters";
import type { GeoResult } from "../../lib/member-calendar/geo";
import type {
  AttendanceReviewResponse,
  MyAttendanceResponse,
  RemoveMarkRequest,
} from "../../lib/member-calendar/attendance";
import type {
  BirthdaysResponse,
  ProfileResponse,
  ProfileUpdateRequest,
} from "../../lib/member-calendar/profile";
import type {
  PhotoCreateRequest,
  PhotoCreateResponse,
  PhotoUploadsResponse,
} from "../../lib/member-calendar/photos";

export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Internal: carries a 409 edit_conflict body out of request(). */
class ConflictBody extends Error {
  constructor(public readonly data: EventEditConflict) {
    super(data.message);
  }
}

const FRIENDLY: Record<string, string> = {
  unauthorized: "Your sign-in expired. Please sign in again.",
  not_member: "Your account is no longer on the member list.",
  discord_required: "Link your Discord account to use the member area.",
  rate_limited: "Too many requests. Wait a minute and try again.",
  server_error: "Something went wrong talking to Google. Please try again.",
};

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      credentials: "same-origin",
      ...init,
      headers: { Accept: "application/json", ...(init?.headers ?? {}) },
    });
  } catch {
    throw new ApiRequestError(0, "network", "You appear to be offline. Check your connection.");
  }
  const data = (await res.json().catch(() => null)) as (T & { ok?: boolean }) | ApiError | null;
  if (res.status === 409 && (data as EventEditConflict | null)?.error === "edit_conflict") {
    throw new ConflictBody(data as EventEditConflict);
  }
  if (!res.ok || !data || (data as ApiError).ok === false) {
    const err = data as ApiError | null;
    const code = err?.error ?? "server_error";
    throw new ApiRequestError(
      res.status,
      code,
      err?.message ?? FRIENDLY[code] ?? FRIENDLY.server_error,
    );
  }
  return data as T;
}

export const getSession = () => request<SessionState>("/api/auth/session");

export const signIn = (credential: string) =>
  request<SessionState>("/api/auth/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ credential }),
  });

/** Asks the officers to add the signed-in non-member (PRD 013, R3). */
export const requestAccess = () =>
  request<RequestAccessResponse>("/api/auth/request-access", { method: "POST" });

export const signOut = () => request<{ ok: true }>("/api/auth/logout", { method: "POST" });

/** Full-page navigation target that starts "Link Discord" (PRD 010, R1.2). */
export const DISCORD_LINK_START = "/api/auth/discord/start";

/** "Link Discord" that comes back to this page afterwards (PRD 024, R1.1). */
export function discordLinkUrl(): string {
  if (typeof window === "undefined") return DISCORD_LINK_START;
  const back = `${window.location.pathname}${window.location.search}`;
  return `${DISCORD_LINK_START}?${new URLSearchParams({ return: back })}`;
}

/** A member API refused the call until Discord is linked (PRD 024, R1.2). */
export const isDiscordRequired = (error: unknown) =>
  error instanceof ApiRequestError && error.code === "discord_required";

/** A profile by address, or `me` for the member's own (PRD 024, R10). */
export const fetchProfile = (slug: string) =>
  request<ProfileResponse>(`/api/profile?${new URLSearchParams({ slug })}`);

export const fetchMyAttendance = (eventId?: string) =>
  request<MyAttendanceResponse>(
    `/api/attendance/mine${eventId ? `?${new URLSearchParams({ event: eventId })}` : ""}`,
  );

export const fetchAttendanceReview = () =>
  request<AttendanceReviewResponse>("/api/attendance/review");

export const removeAttendanceMark = (body: RemoveMarkRequest) =>
  request<{ ok: true }>("/api/attendance/review", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

export const fetchBirthdays = () => request<BirthdaysResponse>("/api/birthdays");

export const saveProfile = (update: ProfileUpdateRequest) =>
  request<ProfileResponse>("/api/profile", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(update),
  });

export async function fetchEvents(
  start: Date,
  end: Date,
  signal?: AbortSignal,
): Promise<CalendarEvent[]> {
  const params = new URLSearchParams({ start: start.toISOString(), end: end.toISOString() });
  const data = await request<EventsResponse>(`/api/calendar/events?${params}`, { signal });
  return data.events;
}

/** Fetches a long range in parallel chunks, merged by event ID in start order. */
export async function fetchEventsRange(
  start: Date,
  end: Date,
  signal?: AbortSignal,
): Promise<CalendarEvent[]> {
  const chunks = await Promise.all(
    splitRange(start, end).map((w) => fetchEvents(w.start, w.end, signal)),
  );
  const byId = new Map<string, CalendarEvent>();
  for (const event of chunks.flat()) byId.set(event.id, event);
  return [...byId.values()].sort(
    (a, b) => new Date(a.start).getTime() - new Date(b.start).getTime(),
  );
}

export async function fetchEvent(id: string): Promise<CalendarEvent | null> {
  try {
    const data = await request<EventsResponse>(
      `/api/calendar/events?${new URLSearchParams({ id })}`,
    );
    return data.events[0] ?? null;
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return null;
    throw error;
  }
}

export const sendRsvp = (eventId: string, choice: RsvpChoice, scope: RsvpScope) =>
  request<RsvpResponse>("/api/calendar/rsvp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ eventId, choice, scope }),
  });

/** Re-sends invitations for upcoming Yes/Maybe RSVPs (PRD 012, R4). */
export const updateMyCalendar = () =>
  request<UpdateCalendarResponse>("/api/calendar/update-my-calendar", { method: "POST" });

/** Officers: refreshes the event lists in Discord's #events-calendar (PRD 016, R4.1). */
export const updateDiscordCalendar = () =>
  request<CalendarBoardResponse>("/api/calendar/discord-board", { method: "POST" });

/** Venue coordinates for map queries (PRD 009, R5.3). Missing keys = not looked up yet. */
export async function geocodeVenueQueries(
  queries: string[],
): Promise<Record<string, GeoResult | null>> {
  const data = await request<{ ok: true; results: Record<string, GeoResult | null> }>(
    "/api/calendar/geocode",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ queries }),
    },
  );
  return data.results;
}

/** Looks up a home location; the server stores nothing (PRD 009, R7). */
export const lookupHomeLocation = (query: string) =>
  request<{ ok: true; label: string; lat: number; lng: number }>("/api/member/geocode", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });

/** Someone else changed a field first (PRD 018, R4.4). */
export class EditConflictApiError extends ApiRequestError {
  constructor(
    message: string,
    public readonly fields: EventEditField[],
    public readonly event: CalendarEvent,
  ) {
    super(409, "edit_conflict", message);
  }
}

/** Saves an event edit (PRD 018, R4). The image part comes in phase 4. */
export async function saveEventEdit(
  edit: EventEditRequest,
  image?: Blob,
): Promise<EventEditResponse> {
  const form = new FormData();
  form.set("edit", JSON.stringify(edit));
  if (image) form.set("image", image, image.type === "image/png" ? "image.png" : "image.jpg");
  try {
    return await request<EventEditResponse>("/api/calendar/event-edit", {
      method: "POST",
      body: form,
    });
  } catch (error) {
    if (error instanceof ConflictBody) {
      throw new EditConflictApiError(error.data.message, error.data.fields, error.data.event);
    }
    throw error;
  }
}

/** Add a new event (PRD 019, R3). */
export function createEvent(event: EventCreateRequest, image?: Blob): Promise<EventCreateResponse> {
  const form = new FormData();
  form.set("event", JSON.stringify(event));
  if (image) form.set("image", image, image.type === "image/png" ? "image.png" : "image.jpg");
  return request<EventCreateResponse>("/api/calendar/event-create", {
    method: "POST",
    body: form,
  });
}

/** How many occurrences have their own value per field, for the series choice (R3.7). */
export async function fetchSeriesOwnValues(
  eventId: string,
  fields: EventEditField[],
): Promise<Record<string, number>> {
  const params = new URLSearchParams({ eventId, fields: fields.join(",") });
  const data = await request<{ ok: true; ownValues: Record<string, number> }>(
    `/api/calendar/event-edit?${params}`,
  );
  return data.ownValues;
}

/* --- Event photo uploads (PRD 021) --------------------------------------- */

/** A short-lived, upload-only Google Photos token for one event (R2). Keep it in memory. */
export const getPhotoUploadToken = (eventId: string) =>
  request<{ ok: true; accessToken: string; expiresAt: number }>("/api/photos/upload-token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ eventId }),
  });

/** Adds uploaded photos to the album with their descriptions (R4.3). */
export const createPhotos = (body: PhotoCreateRequest) =>
  request<PhotoCreateResponse>("/api/photos/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

/** The event's photo total, plus the upload log for organizers (R6.4). */
/** `before` (a previous response's nextBefore) fetches older organizer entries. */
export const fetchPhotoUploads = (eventId: string, before?: number) =>
  request<PhotoUploadsResponse>(
    `/api/photos/uploads?${new URLSearchParams({
      event: eventId,
      ...(before === undefined ? {} : { before: String(before) }),
    })}`,
  );
