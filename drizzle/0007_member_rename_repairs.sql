CREATE TABLE "member_rename_repairs" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "member_rename_repairs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"member_email" text NOT NULL,
	"event_id" text NOT NULL,
	"attendee" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"resolved_at" timestamp with time zone,
	"outcome" text,
	CONSTRAINT "member_rename_repairs_outcome_check" CHECK ("member_rename_repairs"."outcome" is null or "member_rename_repairs"."outcome" in ('readded', 'already_back', 'gone', 'past', 'gave_up'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "member_rename_repairs_open_key" ON "member_rename_repairs" USING btree ("member_email","event_id") WHERE "member_rename_repairs"."resolved_at" is null;