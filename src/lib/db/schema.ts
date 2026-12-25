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
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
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
