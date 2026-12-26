/**
 * Server-only configuration for the member calendar (PRD 008).
 *
 * Values are read at request time: process.env first (Vercel runtime), then
 * astro:env's getSecret, which also sees .env / .env.local in `astro dev`.
 * Never read secrets through import.meta.env: Vite inlines those values into
 * the build output.
 */
import { getSecret } from "astro:env/server";

export function readEnv(name: string): string | undefined {
  const value =
    (typeof process !== "undefined" ? process.env?.[name] : undefined) ?? getSecret(name);
  return value && value.trim() ? value.trim() : undefined;
}

const read = readEnv;

export class ConfigError extends Error {
  constructor(name: string) {
    super(`Missing required environment variable ${name}`);
    this.name = "ConfigError";
  }
}

function required(name: string): string {
  const value = read(name);
  if (!value) throw new ConfigError(name);
  return value;
}

function minutes(name: string, fallback: number): number {
  const n = Number(read(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export type AccessMode = "direct" | "delegated";

export const memberEnv = {
  oauthClientId: () => read("GOOGLE_OAUTH_CLIENT_ID") ?? null,
  requiredOauthClientId: () => required("GOOGLE_OAUTH_CLIENT_ID"),
  calendarId: () => required("GBVA_EVENTS_CALENDAR_ID"),
  /** The public calendar for public event copies (PRD 023, R1.3); unset means no copies. */
  publicEventsCalendarId: () => read("GBVA_PUBLIC_EVENTS_CALENDAR_ID") ?? null,
  /** The public Blob store for copies' images (PRD 023, R7.1), reached with OIDC. */
  publicBlobStoreId: () => read("PUBLIC_BLOB_STORE_ID") ?? null,
  membersGroup: () => read("GBVA_MEMBERS_GROUP") ?? "all-members@ghostbustersva.com",
  organizersGroup: () => read("GBVA_ORGANIZERS_GROUP") ?? "officers@ghostbustersva.com",
  /** Group addresses that may be invited as guests but are not people. */
  groupAddresses: (): string[] => [
    ...new Set([
      memberEnv.membersGroup(),
      memberEnv.organizersGroup(),
      memberEnv.eventEditorsGroup(),
    ]),
  ],
  accessMode: (): AccessMode =>
    read("GOOGLE_ACCESS_MODE") === "delegated" ? "delegated" : "direct",
  delegatedUser: () => read("GOOGLE_DELEGATED_USER") ?? "calendar-automation@ghostbustersva.com",
  serviceAccountKey: () => read("GOOGLE_SERVICE_ACCOUNT_KEY"),
  gcpProjectNumber: () => required("GCP_PROJECT_NUMBER"),
  serviceAccountEmail: () => required("GCP_SERVICE_ACCOUNT_EMAIL"),
  poolId: () => read("GCP_WORKLOAD_IDENTITY_POOL_ID") ?? "vercel",
  providerId: () => read("GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID") ?? "vercel",
  sessionSecret: () => required("SESSION_SECRET"),
  webhookToken: () => read("CALENDAR_WEBHOOK_TOKEN"),
  cronSecret: () => read("CRON_SECRET"),
  // Vercel Marketplace Upstash provides KV_REST_API_*; plain Upstash uses UPSTASH_REDIS_REST_*.
  redisUrl: () => read("UPSTASH_REDIS_REST_URL") ?? read("KV_REST_API_URL"),
  redisToken: () => read("UPSTASH_REDIS_REST_TOKEN") ?? read("KV_REST_API_TOKEN"),
  /** Re-check group membership after this many minutes (default 12h). */
  membershipTtlMinutes: () => minutes("MEMBERSHIP_TTL_MINUTES", 12 * 60),
  /** Late-change window before an event's start (default 120 minutes). */
  lateChangeWindowMinutes: () => minutes("LATE_CHANGE_WINDOW_MINUTES", 120),
  /* Discord (PRD 010). All optional: the integration is off unless every one is set. */
  discordClientId: () => read("DISCORD_CLIENT_ID"),
  discordClientSecret: () => read("DISCORD_CLIENT_SECRET"),
  discordBotToken: () => read("DISCORD_BOT_TOKEN"),
  discordGuildId: () => read("DISCORD_GUILD_ID"),
  discordEventsChannelId: () => read("DISCORD_EVENTS_CHANNEL_ID"),
  /** `#events-calendar`, where the three event lists live (PRD 016). */
  discordCalendarChannelId: () => read("DISCORD_CALENDAR_CHANNEL_ID"),
  /** Bearer token the GBVA Automation bot sends to the calendar webhook (PRD 016, R4.2). */
  discordAutomationToken: () => read("DISCORD_AUTOMATION_TOKEN"),
  /** True only when every Discord variable is set (PRD 010 feature switch). */
  discordEnabled: (): boolean =>
    Boolean(
      memberEnv.discordClientId() &&
      memberEnv.discordClientSecret() &&
      memberEnv.discordBotToken() &&
      memberEnv.discordGuildId() &&
      memberEnv.discordEventsChannelId(),
    ),
  /* Access requests (PRD 013). The sheet ID stays out of the repo: it holds members' details. */
  membershipSheetId: () => read("MEMBERSHIP_SHEET_ID"),
  membershipWorksheet: () => read("MEMBERSHIP_WORKSHEET") ?? "Membership",
  /** Where access requests are emailed (default: the organizers group). */
  officersEmail: () => read("OFFICERS_EMAIL") ?? memberEnv.organizersGroup(),
  /* Event editing (PRD 018). */
  /** Who may edit events from the calendar (default: the organizers group). */
  eventEditorsGroup: () => read("GBVA_EVENT_EDITORS_GROUP") ?? memberEnv.organizersGroup(),
  /** The shared Drive folder hero images are uploaded to. Image editing is off without it. */
  eventImagesFolderId: () => read("EVENT_IMAGES_FOLDER_ID"),
  /* Event photo uploads (PRD 021, docs/PHOTOS_SETUP.md). Off unless the first four are set. */
  photosClientId: () => read("GOOGLE_PHOTOS_CLIENT_ID"),
  photosClientSecret: () => read("GOOGLE_PHOTOS_CLIENT_SECRET"),
  /** calendar-automation@'s refresh token, appendonly scope only (`npm run setup:photos`). */
  photosRefreshToken: () => read("GOOGLE_PHOTOS_REFRESH_TOKEN"),
  /** An album the app created; hand-made albums don't accept uploads. */
  photosAlbumId: () => read("GOOGLE_PHOTOS_ALBUM_ID"),
  /** Optional share link, shown after uploads. */
  photosAlbumUrl: () => read("GOOGLE_PHOTOS_ALBUM_URL"),
  photosEnabled: (): boolean =>
    Boolean(
      memberEnv.photosClientId() &&
      memberEnv.photosClientSecret() &&
      memberEnv.photosRefreshToken() &&
      memberEnv.photosAlbumId(),
    ),
  siteOrigin: (): string => {
    // import.meta.env only exists under Astro/Vite, not in scripts run by plain Node.
    const site = read("SITE_URL") ?? import.meta.env?.SITE ?? "";
    try {
      return new URL(site).origin;
    } catch {
      return "";
    }
  },
};
