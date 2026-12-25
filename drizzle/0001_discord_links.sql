CREATE TABLE "discord_links" (
	"member_email" text PRIMARY KEY NOT NULL,
	"discord_id" text NOT NULL,
	"username" text NOT NULL,
	"linked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "discord_links_discord_id_key" UNIQUE("discord_id")
);
--> statement-breakpoint
CREATE TABLE "member_series" (
	"member_email" text NOT NULL,
	"series_key" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_series_pkey" PRIMARY KEY("member_email","series_key")
);
