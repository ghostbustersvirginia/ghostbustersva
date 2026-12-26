CREATE TABLE "public_event_changes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "public_event_changes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"event_id" text NOT NULL,
	"copy_id" text NOT NULL,
	"action" text NOT NULL,
	"source" text NOT NULL,
	"editor_email" text,
	"title" text NOT NULL,
	"fields" text[] DEFAULT '{}'::text[] NOT NULL,
	CONSTRAINT "public_event_changes_action_check" CHECK ("public_event_changes"."action" in ('published', 'updated', 'cancelled', 'restored', 'unpublished')),
	CONSTRAINT "public_event_changes_source_check" CHECK ("public_event_changes"."source" in ('site', 'sync', 'backfill'))
);
--> statement-breakpoint
CREATE INDEX "public_event_changes_event_idx" ON "public_event_changes" USING btree ("event_id","at");