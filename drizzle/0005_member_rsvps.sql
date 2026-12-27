CREATE TABLE "member_rsvps" (
	"event_id" text NOT NULL,
	"member_email" text NOT NULL,
	"status" text NOT NULL,
	"event_title" text NOT NULL,
	"event_start" timestamp with time zone NOT NULL,
	"event_end" timestamp with time zone NOT NULL,
	"day_group_title" text,
	"cancelled" boolean DEFAULT false NOT NULL,
	"source" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_rsvps_pkey" PRIMARY KEY("event_id","member_email"),
	CONSTRAINT "member_rsvps_status_check" CHECK ("member_rsvps"."status" in ('yes', 'maybe', 'no', 'none', 'removed')),
	CONSTRAINT "member_rsvps_source_check" CHECK ("member_rsvps"."source" in ('site', 'google'))
);
--> statement-breakpoint
CREATE INDEX "member_rsvps_member_idx" ON "member_rsvps" USING btree ("member_email","event_start");--> statement-breakpoint
CREATE INDEX "member_rsvps_start_idx" ON "member_rsvps" USING btree ("event_start");