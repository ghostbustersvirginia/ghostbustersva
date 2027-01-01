/**
 * Shared API shapes for the member calendar (PRD 008).
 * Browser-safe: no server imports.
 */
import type { ChapterKey } from "./chapters";
import type { PublicTimes } from "./public-events";

/** Google Calendar attendee responseStatus values we expose. */
export type GoogleResponseStatus = "accepted" | "tentative" | "declined" | "needsAction";

/** What a member can choose in the RSVP dialog. */
export type RsvpChoice = "accepted" | "tentative" | "declined" | "remove";

export type RsvpScope = "single" | "following";

export interface AttendeeSummary {
  name: string;
  status: GoogleResponseStatus;
  isMe: boolean;
  /** The attendee's profile address (PRD 024, R9.2); absent without a profile. */
  slug?: string;
}

export interface CalendarEvent {
  id: string;
  recurringEventId: string | null;
  /** Title with the chapter prefix removed. */
  title: string;
  rawTitle: string;
  chapter: ChapterKey | null;
  /** Title started with `Interest - ` (gauging interest). */
  interest: boolean;
  /** ISO date-time, or YYYY-MM-DD for all-day events. */
  start: string;
  /** Exclusive end, as Google returns it. */
  end: string;
  allDay: boolean;
  location: string | null;
  /** Where to map the event: location text, or a place read from a Google Maps link. */
  mapQuery: string | null;
  /** Place text to show when the location field is empty or just a link. */
  mapLabel: string | null;
  /** The event's Google Maps link, if it has one. */
  mapUrl: string | null;
  /** Hero image (first PNG/JPEG attachment); `version` changes when it does. */
  image: { version: string } | null;
  /** Sanitized HTML: the private part only, without the public block (PRD 023, R2.7). */
  descriptionHtml: string | null;
  /** Marked `#public`, and not an Interest event (PRD 023, R2). */
  isPublic: boolean;
  /** Sanitized HTML of the public description, when public and there is one. */
  publicDescriptionHtml: string | null;
  /** The public start and end times, when public and set (R4.9). */
  publicTimes: PublicTimes | null;
  htmlLink: string | null;
  myStatus: GoogleResponseStatus | null;
  counts: { yes: number; maybe: number; no: number };
  attendees: AttendeeSummary[];
  changedSinceRsvp: boolean;
  rsvpAllowed: boolean;
  rsvpBlockedReason: string | null;
  /** Organized by the GBVA Events calendar, so the site can edit it (PRD 018, R1.5). */
  organizedBySite: boolean;
  /** The series' Discord thread, when one exists (PRD 010, R3.4). */
  discordThreadUrl: string | null;
}

/** Discord link state for the signed-in member (PRD 010, R1.1). */
export interface DiscordLinkState {
  /** False when the integration is switched off; the UI hides the control. */
  enabled: boolean;
  /** The member's own Discord username when linked. */
  username: string | null;
}

/**
 * `?discord=` status the link routes redirect back with (PRD 010, R1.3). There's
 * no "unlinked": members change accounts rather than unlink (PRD 024, R1.3).
 */
export type DiscordLinkStatus =
  "linked" | "unlinked" | "cancelled" | "expired" | "unavailable" | "error";

export type SessionState =
  | { state: "signed-out"; clientId: string | null }
  | {
      state: "not-member";
      email: string;
      clientId: string | null;
      /** Whether they've already asked for access (PRD 013, R4.4). */
      request: "none" | "pending";
    }
  | {
      state: "member";
      user: {
        email: string;
        name: string;
        isOrganizer: boolean;
        /** In the event editors group: the dialog shows Edit (PRD 018, R1). */
        canEditEvents: boolean;
        /** Editors can also change the hero image: the image folder is set up (R8.1). */
        canEditEventImages: boolean;
      };
      clientId: string | null;
      discord: DiscordLinkState;
      /** Officers only: whether "Update Discord Calendar" is available (PRD 016, R4.1). */
      calendarBoard?: boolean;
      /** Photo uploads are set up: started events link to the upload page (PRD 021, R1.5). */
      photos?: boolean;
    };

export interface EventsResponse {
  ok: true;
  events: CalendarEvent[];
}

export interface RsvpResponse {
  ok: true;
  event: CalendarEvent;
  /** For "following": the instances updated and any that failed. */
  applied: string[];
  failed: { id: string; start: string }[];
  appliedThrough: string | null;
}

/* --- Editing events (PRD 018) ------------------------------------------ */

/**
 * An event's date and time as the editor sees them, in Eastern time.
 * All-day: dates, with Google's exclusive end. Timed: wall-clock
 * `YYYY-MM-DDTHH:mm` in America/New_York.
 */
export type EventWhen =
  | { allDay: true; startDate: string; endDate: string }
  | { allDay: false; start: string; end: string };

/** A changed field: the value the editor started from, and the new one (R4.2). */
export interface FieldChange<T> {
  from: T;
  to: T;
}

export interface EventChanges {
  /** The full title as saved in Google, prefixes included (R2.1). */
  title?: FieldChange<string>;
  when?: FieldChange<EventWhen>;
  /** "" for no location. */
  location?: FieldChange<string>;
  /** Sanitized HTML, as `descriptionHtml`; "" for none. */
  description?: FieldChange<string>;
  /**
   * The hero image (R4.8, R4.9). `from` is the `image.version` the editor
   * saw, or null for none. "set" comes with an `image` file part.
   */
  image?: ImageChange;
}

export interface ImageChange {
  from: string | null;
  to: "set" | "remove";
}

export type EventEditField = keyof EventChanges;

/** `single`: this event or occurrence. `series`: the whole series (R3.7). */
export type EventEditScope = "single" | "series";

/** The `edit` part of `POST /api/calendar/event-edit` (R4.2). */
export interface EventEditRequest {
  eventId: string;
  scope: EventEditScope;
  notify: boolean;
  changes: EventChanges;
}

export interface EventEditResponse {
  ok: true;
  event: CalendarEvent;
  /** Series saves: occurrences whose own value for a changed field was replaced (R4.6). */
  replacedOverrides: number;
  /** Other days of a multi-day event given the same public settings (PRD 023, R4.5). */
  otherDaysUpdated: number;
  /** "failed": the public copy couldn't be updated yet (PRD 023, R5.9). */
  publicCopy: "not-needed" | "updated" | "failed";
  /** After a time move, whether the RSVPs Google cleared were put back (R5.2). */
  rsvpRestore: "not-needed" | "restored" | "failed";
  /** A new image: whether guests can open it in Google (link sharing, R4.8). */
  imageSharing: "not-needed" | "shared" | "failed";
  /** "Save and notify": emails sent and failed; null for a plain Save (R6.6). */
  notified: NotifyResult | null;
}

/** "Save and notify" (R6.6). `error`: the emails couldn't be prepared at all. */
export interface NotifyResult {
  sent: number;
  failed: number;
  error?: true;
  /** Nobody was emailed because only the public details changed (PRD 023, R4.6). */
  publicOnly?: true;
}

/** The `event` part of `POST /api/calendar/event-create` (PRD 019, R3.2). */
export interface EventCreateRequest {
  /** Made by the browser, once per form (R3.6). */
  eventId: string;
  /** The full title as saved, with any chapter and Interest prefixes. */
  title: string;
  when: EventWhen;
  location: string;
  /** HTML; sanitized on save. */
  description: string;
  /** An `image` file part comes with the request. */
  image: boolean;
}

export interface EventCreateResponse {
  ok: true;
  /** The first day: the event the dialog opens. */
  event: CalendarEvent;
  /** Every day's event, first day first; one for a one-day event (R5.1). */
  days: CalendarEvent[];
  imageSharing: "not-needed" | "shared" | "failed";
  /** "failed": a public copy couldn't be made yet (PRD 023, R5.9). */
  publicCopy: "not-needed" | "updated" | "failed";
}

/** 409 when someone else changed a field first (R4.4). */
export interface EventEditConflict {
  ok: false;
  error: "edit_conflict";
  message: string;
  fields: EventEditField[];
  event: CalendarEvent;
}

/** "Update My Calendar" result (PRD 012, R4.6, R4.7). */
/** Result of refreshing the `#events-calendar` messages (PRD 016, R4.3). */
export interface CalendarBoardResponse {
  ok: true;
  created: number;
  edited: number;
  unchanged: number;
  /** Rows listed across the three messages. */
  events: number;
}

export interface UpdateCalendarResponse {
  ok: true;
  /** Invitations sent. */
  sent: number;
  /** Invitations planned: one per one-off event, one per series. */
  total: number;
}

/** "Request access" result (PRD 013, R3). "member": they're on the list now. */
export interface RequestAccessResponse {
  ok: true;
  status: "added" | "pending" | "member";
}

export interface ApiError {
  ok: false;
  error: string;
  message?: string;
}
