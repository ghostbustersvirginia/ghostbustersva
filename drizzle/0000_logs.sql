CREATE TABLE "event_edits" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "event_edits_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"at" timestamp with time zone NOT NULL,
	"action" text NOT NULL,
	"editor_email" text NOT NULL,
	"event_id" text NOT NULL,
	"scope" text NOT NULL,
	"fields" text[] NOT NULL,
	"notified" boolean NOT NULL,
	CONSTRAINT "event_edits_entry_key" UNIQUE("at","editor_email","event_id"),
	CONSTRAINT "event_edits_action_check" CHECK ("event_edits"."action" in ('edit', 'create'))
);
--> statement-breakpoint
CREATE TABLE "late_rsvp_changes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "late_rsvp_changes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"event_id" text NOT NULL,
	"event_title" text NOT NULL,
	"raw_title" text NOT NULL,
	"chapter" text,
	"event_start" text NOT NULL,
	"member_email" text NOT NULL,
	"member_name" text NOT NULL,
	"previous_status" text NOT NULL,
	"new_status" text NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	"minutes_before_start" integer NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "late_rsvp_changes_entry_key" UNIQUE("event_id","member_email","changed_at","new_status"),
	CONSTRAINT "late_rsvp_changes_source_check" CHECK ("late_rsvp_changes"."source" in ('site', 'google'))
);
--> statement-breakpoint
CREATE TABLE "photo_upload_items" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "photo_upload_items_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"upload_id" integer NOT NULL,
	"position" integer NOT NULL,
	"file_name" text NOT NULL,
	"media_item_id" text NOT NULL,
	"product_url" text NOT NULL,
	"caption" text,
	CONSTRAINT "photo_upload_items_media_item_key" UNIQUE("media_item_id")
);
--> statement-breakpoint
CREATE TABLE "photo_uploads" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "photo_uploads_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"event_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"member_email" text NOT NULL,
	"member_name" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "photo_uploads_entry_key" UNIQUE("event_id","member_email","at")
);
--> statement-breakpoint
ALTER TABLE "photo_upload_items" ADD CONSTRAINT "photo_upload_items_upload_id_photo_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."photo_uploads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_edits_event_idx" ON "event_edits" USING btree ("event_id","at");--> statement-breakpoint
CREATE INDEX "event_edits_editor_idx" ON "event_edits" USING btree ("editor_email","at");--> statement-breakpoint
CREATE INDEX "late_rsvp_changes_changed_idx" ON "late_rsvp_changes" USING btree ("changed_at");--> statement-breakpoint
CREATE INDEX "photo_upload_items_upload_idx" ON "photo_upload_items" USING btree ("upload_id","position");--> statement-breakpoint
CREATE INDEX "photo_uploads_event_idx" ON "photo_uploads" USING btree ("event_id","at","id");