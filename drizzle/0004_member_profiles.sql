CREATE TABLE "member_profile_changes" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "member_profile_changes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"profile_id" text NOT NULL,
	"field" text NOT NULL,
	"old_value" text,
	"new_value" text,
	"counted" boolean NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_profile_changes_field_check" CHECK ("member_profile_changes"."field" in ('slug', 'display_name', 'birthday'))
);
--> statement-breakpoint
CREATE TABLE "member_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"member_email" text NOT NULL,
	"google_name" text DEFAULT '' NOT NULL,
	"display_name" text,
	"display_name_key" text,
	"slug" text NOT NULL,
	"custom_slug" boolean DEFAULT false NOT NULL,
	"birth_month" integer,
	"birth_day" integer,
	"birth_year" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_profiles_member_email_key" UNIQUE("member_email"),
	CONSTRAINT "member_profiles_display_name_key" UNIQUE("display_name_key"),
	CONSTRAINT "member_profiles_slug_key" UNIQUE("slug"),
	CONSTRAINT "member_profiles_birth_month_check" CHECK ("member_profiles"."birth_month" between 1 and 12),
	CONSTRAINT "member_profiles_birth_day_check" CHECK ("member_profiles"."birth_day" between 1 and 31),
	CONSTRAINT "member_profiles_birthday_pair_check" CHECK (("member_profiles"."birth_month" is null) = ("member_profiles"."birth_day" is null))
);
--> statement-breakpoint
ALTER TABLE "member_profile_changes" ADD CONSTRAINT "member_profile_changes_profile_id_member_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."member_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_profile_changes_profile_idx" ON "member_profile_changes" USING btree ("profile_id","at");