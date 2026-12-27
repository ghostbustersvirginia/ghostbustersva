/**
 * Neon Postgres schema (PRD 022). drizzle-kit reads this file to generate the
 * migrations in /drizzle; never push it to a database directly (R2.2).
 *
 * Every migration must be additive, because all previews share one Neon branch
 * (R2.4). Emails are stored normalized (lowercase, trimmed).
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/* --- Phase 1: logs (R3) --------------------------------------------------- */

/** Event edits and creations (PRD 018, R4.12; PRD 019, R4.5): field names, never values. */
export const eventEdits = pgTable(
  "event_edits",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    at: at("at").notNull(),
    action: text("action").notNull(),
    editorEmail: text("editor_email").notNull(),
    eventId: text("event_id").notNull(),
    scope: text("scope").notNull(),
    fields: text("fields").array().notNull(),
    notified: boolean("notified").notNull(),
  },
  (t) => [
    unique("event_edits_entry_key").on(t.at, t.editorEmail, t.eventId),
    index("event_edits_event_idx").on(t.eventId, t.at),
    index("event_edits_editor_idx").on(t.editorEmail, t.at),
    check("event_edits_action_check", sql`${t.action} in ('edit', 'create')`),
  ],
);

/** RSVP changes made close to an event's start (PRD 008, R7). */
export const lateRsvpChanges = pgTable(
  "late_rsvp_changes",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    eventId: text("event_id").notNull(),
    eventTitle: text("event_title").notNull(),
    rawTitle: text("raw_title").notNull(),
    chapter: text("chapter"),
    /** A date for all-day events, otherwise a date-time, as Google gives it. */
    eventStart: text("event_start").notNull(),
    memberEmail: text("member_email").notNull(),
    memberName: text("member_name").notNull(),
    previousStatus: text("previous_status").notNull(),
    newStatus: text("new_status").notNull(),
    changedAt: at("changed_at").notNull(),
    minutesBeforeStart: integer("minutes_before_start").notNull(),
    source: text("source").notNull(),
  },
  (t) => [
    unique("late_rsvp_changes_entry_key").on(t.eventId, t.memberEmail, t.changedAt, t.newStatus),
    index("late_rsvp_changes_changed_idx").on(t.changedAt),
    check("late_rsvp_changes_source_check", sql`${t.source} in ('site', 'google')`),
  ],
);

/** One row per batch of photos a member added to the album (PRD 021, R6). */
export const photoUploads = pgTable(
  "photo_uploads",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    eventId: text("event_id").notNull(),
    at: at("at").notNull(),
    memberEmail: text("member_email").notNull(),
    memberName: text("member_name").notNull(),
    note: text("note").notNull().default(""),
    /** Photos in the batch that Google refused. */
    failed: integer("failed").notNull().default(0),
  },
  (t) => [
    unique("photo_uploads_entry_key").on(t.eventId, t.memberEmail, t.at),
    index("photo_uploads_event_idx").on(t.eventId, t.at, t.id),
  ],
);

/** The photos in a batch, in the order they were added. */
export const photoUploadItems = pgTable(
  "photo_upload_items",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    uploadId: integer("upload_id")
      .notNull()
      .references(() => photoUploads.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    fileName: text("file_name").notNull(),
    mediaItemId: text("media_item_id").notNull().unique("photo_upload_items_media_item_key"),
    productUrl: text("product_url").notNull(),
    caption: text("caption"),
  },
  (t) => [index("photo_upload_items_upload_idx").on(t.uploadId, t.position)],
);

/* --- Phase 2: Discord links and series (R4) ------------------------------- */

/**
 * A member's linked Discord account (PRD 010, R1). The unique discord_id keeps
 * one Discord account to one member; linking it to a second member replaces the
 * first link (R1.4). Links last until unlinked.
 */
export const discordLinks = pgTable("discord_links", {
  memberEmail: text("member_email").primaryKey(),
  discordId: text("discord_id").notNull().unique("discord_links_discord_id_key"),
  username: text("username").notNull(),
  linkedAt: at("linked_at").notNull(),
});

/** Series a member RSVP'd Yes or Maybe to (PRD 010, R4.1–R4.3), by series key. */
export const memberSeries = pgTable(
  "member_series",
  {
    memberEmail: text("member_email").notNull(),
    seriesKey: text("series_key").notNull(),
    addedAt: at("added_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "member_series_pkey", columns: [t.memberEmail, t.seriesKey] })],
);

/* --- Phase 3: Discord message records (R5) -------------------------------- */

/**
 * The Discord thread for a series (PRD 010, R2; PRD 014; PRD 017), keyed by the
 * series key, or by the owning day of a multi-day event. Two keys can name the
 * same thread (an Apollo thread, PRD 015), so thread_id isn't unique.
 */
export const discordThreads = pgTable("discord_threads", {
  seriesKey: text("series_key").primaryKey(),
  threadId: text("thread_id").notNull(),
  url: text("url").notNull(),
  createdAt: at("created_at").notNull(),
  /** The starter message (PRD 014, R2). */
  messageId: text("message_id"),
  /** SHA-256 of the last summary written (PRD 014, R3.4). */
  contentHash: text("content_hash"),
  /** Title, start, end and location last announced (PRD 014, R5.1). */
  eventSignature: text("event_signature"),
  /** Whether the cancellation notice was posted (PRD 014, R5.3). */
  cancelledPosted: boolean("cancelled_posted").notNull().default(false),
  /** Event IDs of every day of a multi-day event, owner included (PRD 017, R2). */
  days: text("days").array(),
  updatedAt: at("updated_at").notNull().defaultNow(),
});

/**
 * Multi-day pointers (PRD 017, R2.2): a day's event ID to the key whose record
 * holds its thread. No foreign key on purpose: a merge can leave a pointer at a
 * key that itself points on, and pointers outlive a forgotten record (R6).
 */
export const discordThreadPointers = pgTable("discord_thread_pointers", {
  eventId: text("event_id").primaryKey(),
  targetKey: text("target_key").notNull(),
});

/** The calendar board's three messages (PRD 016): one row, id fixed at 1. */
export const discordCalendarBoard = pgTable(
  "discord_calendar_board",
  {
    id: integer("id").primaryKey().default(1),
    channelId: text("channel_id").notNull(),
    /** In order: `{ id, hash }` per message. */
    messages: jsonb("messages").$type<{ id: string; hash: string }[]>().notNull(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [check("discord_calendar_board_single_row", sql`${t.id} = 1`)],
);

/* --- Public events (PRD 023) ---------------------------------------------- */

/**
 * The publish log (PRD 023, R8): one row per write to the public calendar.
 * Append-only and kept forever; nothing reads it back.
 */
export const publicEventChanges = pgTable(
  "public_event_changes",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    at: at("at").notNull().defaultNow(),
    /** The private event, and its copy on the public calendar. */
    eventId: text("event_id").notNull(),
    copyId: text("copy_id").notNull(),
    action: text("action").notNull(),
    source: text("source").notNull(),
    /** The signed-in editor, for `site` only. */
    editorEmail: text("editor_email"),
    /** The copy's title at the time. */
    title: text("title").notNull(),
    /** For `updated`: the copy fields that changed. */
    fields: text("fields")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
  },
  (t) => [
    index("public_event_changes_event_idx").on(t.eventId, t.at),
    check(
      "public_event_changes_action_check",
      sql`${t.action} in ('published', 'updated', 'cancelled', 'restored', 'unpublished')`,
    ),
    check("public_event_changes_source_check", sql`${t.source} in ('site', 'sync', 'backfill')`),
  ],
);

/* --- Member profiles (PRD 024) -------------------------------------------- */

/**
 * One profile per member (PRD 024, R2.1), keyed by a stable ID that never
 * changes. The slug is the address (R3) and changes with Discord or by choice.
 * Display name and birthday columns are filled in by later phases (R4, R5).
 */
export const memberProfiles = pgTable(
  "member_profiles",
  {
    id: text("id").primaryKey(),
    memberEmail: text("member_email").notNull().unique("member_profiles_member_email_key"),
    /** The name from the member's last Google sign-in. */
    googleName: text("google_name").notNull().default(""),
    displayName: text("display_name"),
    /** Lowercased display name; unique, so two members can't share one (R4.2). */
    displayNameKey: text("display_name_key").unique("member_profiles_display_name_key"),
    slug: text("slug").notNull().unique("member_profiles_slug_key"),
    /** True when the member chose the slug; false while it follows Discord (R3.4). */
    customSlug: boolean("custom_slug").notNull().default(false),
    birthMonth: integer("birth_month"),
    birthDay: integer("birth_day"),
    birthYear: integer("birth_year"),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("member_profiles_birth_month_check", sql`${t.birthMonth} between 1 and 12`),
    check("member_profiles_birth_day_check", sql`${t.birthDay} between 1 and 31`),
    check(
      "member_profiles_birthday_pair_check",
      sql`(${t.birthMonth} is null) = (${t.birthDay} is null)`,
    ),
  ],
);

/**
 * Every profile change (R2.2): history, and the count behind the change limit
 * (R2.5). One save that changes several fields writes one row per field, all
 * with the same `at`, and counts once. Automatic changes and first-time values
 * don't count (`counted` false).
 */
export const memberProfileChanges = pgTable(
  "member_profile_changes",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    profileId: text("profile_id")
      .notNull()
      .references(() => memberProfiles.id, { onDelete: "cascade" }),
    field: text("field").notNull(),
    oldValue: text("old_value"),
    newValue: text("new_value"),
    counted: boolean("counted").notNull(),
    at: at("at").notNull().defaultNow(),
  },
  (t) => [
    index("member_profile_changes_profile_idx").on(t.profileId, t.at),
    check(
      "member_profile_changes_field_check",
      sql`${t.field} in ('slug', 'display_name', 'birthday')`,
    ),
  ],
);

/**
 * The site's own record of RSVPs (PRD 024, R6): one row per member per event
 * (each occurrence of a series is its own event). Google Calendar stays the
 * source of truth; this is what attendance marking (R7) reads, kept forever.
 */
export const memberRsvps = pgTable(
  "member_rsvps",
  {
    eventId: text("event_id").notNull(),
    memberEmail: text("member_email").notNull(),
    /** `none` is a guest who hasn't answered (Google's needsAction). */
    status: text("status").notNull(),
    eventTitle: text("event_title").notNull(),
    /** Midnight America/New_York for all-day events. */
    eventStart: at("event_start").notNull(),
    eventEnd: at("event_end").notNull(),
    /**
     * For a day of a multi-day event (PRD 017): its normalized base title. Days
     * with the same title starting within 6 days are one event (R7.2).
     */
    dayGroupTitle: text("day_group_title"),
    cancelled: boolean("cancelled").notNull().default(false),
    source: text("source").notNull(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "member_rsvps_pkey", columns: [t.eventId, t.memberEmail] }),
    index("member_rsvps_member_idx").on(t.memberEmail, t.eventStart),
    index("member_rsvps_start_idx").on(t.eventStart),
    check(
      "member_rsvps_status_check",
      sql`${t.status} in ('yes', 'maybe', 'no', 'none', 'removed')`,
    ),
    check("member_rsvps_source_check", sql`${t.source} in ('site', 'google')`),
  ],
);

/**
 * Attendance marks (PRD 024, R7): a member's own report that they attended an
 * event, made with a photo upload. A multi-day event has one key for all its
 * days (R7.2). Officers remove a mark by setting removed_at (R8.3); a removed
 * mark stays, and the member can mark the event again.
 */
export const eventAttendance = pgTable(
  "event_attendance",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    memberEmail: text("member_email").notNull(),
    /** The event ID, or for a multi-day event the ID of the member's first day (R7.2). */
    attendanceKey: text("attendance_key").notNull(),
    /** The day or occurrence the member marked. */
    eventId: text("event_id").notNull(),
    uploadId: integer("upload_id").references(() => photoUploads.id, { onDelete: "set null" }),
    /** The member's RSVP when they marked it (R8.1). */
    rsvpStatus: text("rsvp_status").notNull(),
    markedAt: at("marked_at").notNull().defaultNow(),
    removedAt: at("removed_at"),
    removedBy: text("removed_by"),
    removedReason: text("removed_reason"),
  },
  (t) => [
    uniqueIndex("event_attendance_active_key")
      .on(t.memberEmail, t.attendanceKey)
      .where(sql`${t.removedAt} is null`),
    index("event_attendance_member_idx").on(t.memberEmail, t.markedAt),
    index("event_attendance_marked_idx").on(t.markedAt),
    check("event_attendance_rsvp_status_check", sql`${t.rsvpStatus} in ('yes', 'maybe')`),
  ],
);

/**
 * Members the rename job left off an event (PRD 024, R4.5): it took them off
 * to change their name and couldn't put them back. The daily cron puts them
 * back from `attendee`, their own attendee entry with their answer.
 */
export const memberRenameRepairs = pgTable(
  "member_rename_repairs",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    memberEmail: text("member_email").notNull(),
    eventId: text("event_id").notNull(),
    /** The Google attendee object to put back. */
    attendee: jsonb("attendee").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    resolvedAt: at("resolved_at"),
    /** readded | already_back | gone | past | gave_up */
    outcome: text("outcome"),
  },
  (t) => [
    uniqueIndex("member_rename_repairs_open_key")
      .on(t.memberEmail, t.eventId)
      .where(sql`${t.resolvedAt} is null`),
    check(
      "member_rename_repairs_outcome_check",
      sql`${t.outcome} is null or ${t.outcome} in ('readded', 'already_back', 'gone', 'past', 'gave_up')`,
    ),
  ],
);
