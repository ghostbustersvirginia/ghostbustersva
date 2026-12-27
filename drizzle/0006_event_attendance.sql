CREATE TABLE "event_attendance" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "event_attendance_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"member_email" text NOT NULL,
	"attendance_key" text NOT NULL,
	"event_id" text NOT NULL,
	"upload_id" integer,
	"rsvp_status" text NOT NULL,
	"marked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" text,
	"removed_reason" text,
	CONSTRAINT "event_attendance_rsvp_status_check" CHECK ("event_attendance"."rsvp_status" in ('yes', 'maybe'))
);
--> statement-breakpoint
ALTER TABLE "event_attendance" ADD CONSTRAINT "event_attendance_upload_id_photo_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."photo_uploads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "event_attendance_active_key" ON "event_attendance" USING btree ("member_email","attendance_key") WHERE "event_attendance"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "event_attendance_member_idx" ON "event_attendance" USING btree ("member_email","marked_at");--> statement-breakpoint
CREATE INDEX "event_attendance_marked_idx" ON "event_attendance" USING btree ("marked_at");