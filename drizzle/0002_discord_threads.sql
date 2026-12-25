CREATE TABLE "discord_calendar_board" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"channel_id" text NOT NULL,
	"messages" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discord_calendar_board_single_row" CHECK ("discord_calendar_board"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "discord_thread_pointers" (
	"event_id" text PRIMARY KEY NOT NULL,
	"target_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "discord_threads" (
	"series_key" text PRIMARY KEY NOT NULL,
	"thread_id" text NOT NULL,
	"url" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"message_id" text,
	"content_hash" text,
	"event_signature" text,
	"cancelled_posted" boolean DEFAULT false NOT NULL,
	"days" text[],
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
