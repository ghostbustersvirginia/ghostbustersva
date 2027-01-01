/**
 * Daily Vercel cron: renew the Google Calendar push channel and run a sync
 * as a safety net for missed notifications (PRD 008, R7.5). It also puts
 * back members a rename left off an event (PRD 024, R4.5), and, once, fills
 * in the RSVP record from Google Calendar's guest lists (PRD 024, R6).
 */
import type { APIRoute } from "astro";
import { timingSafeEqual } from "node:crypto";
import { memberEnv } from "../../../lib/member-calendar/server/env";
import { json } from "../../../lib/member-calendar/server/http";
import { syncPublicEvents } from "../../../lib/member-calendar/server/public-copy-service";
import { repairRenames } from "../../../lib/member-calendar/server/rename-repair";
import { backfillMemberRsvps } from "../../../lib/member-calendar/server/rsvp-backfill";
import {
  renewWatchChannel,
  syncRecentEvents,
} from "../../../lib/member-calendar/server/sync-service";

export const prerender = false;

function authorized(request: Request): boolean {
  const secret = memberEnv.cronSecret();
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export const GET: APIRoute = async ({ request }) => {
  if (!authorized(request)) return new Response(null, { status: 401 });

  const result: Record<string, unknown> = {};
  try {
    result.sync = await syncRecentEvents();
  } catch (error) {
    console.error("[member-calendar] cron sync failed:", error);
    result.sync = "failed";
  }
  // The daily pass also reconciles copies outside the window (PRD 023, R5.4).
  try {
    const sync = await syncPublicEvents({ source: "sync", reconcile: true });
    result.publicEvents = { writes: sync.writes, failed: sync.failed };
  } catch (error) {
    console.error("[public-events] cron sync failed:", error);
    result.publicEvents = "failed";
  }
  try {
    result.renameRepairs = await repairRenames();
  } catch (error) {
    console.error("[profile] rename repairs failed:", error);
    result.renameRepairs = "failed";
  }
  // After the sync, so its rows (newer answers) are in first.
  try {
    result.rsvpBackfill = await backfillMemberRsvps();
  } catch (error) {
    console.error("[profile] RSVP backfill failed:", error);
    result.rsvpBackfill = "failed";
  }
  try {
    result.channel = await renewWatchChannel();
  } catch (error) {
    console.error("[member-calendar] channel renewal failed:", error);
    result.channel = "failed";
  }
  return json({ ok: result.sync !== "failed" && result.channel !== "failed", ...result });
};
