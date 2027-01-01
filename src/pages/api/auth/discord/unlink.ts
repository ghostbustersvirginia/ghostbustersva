/**
 * Unlinks the member's Discord account (PRD 010, R1.5; PRD 024, R1.3). Linking
 * is optional, so a member can undo it. Thread membership is left as is. The
 * profile's default address goes back to the generated one (R3.2, R3.3),
 * unless the member set their own.
 */
import type { APIRoute } from "astro";
import { deleteDiscordLink } from "../../../../lib/member-calendar/server/discord-store";
import {
  apiError,
  isAllowedOrigin,
  json,
  requireMember,
  withCookie,
} from "../../../../lib/member-calendar/server/http";
import { ensureMemberProfile } from "../../../../lib/member-calendar/server/profiles";

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (!isAllowedOrigin(request)) return apiError("invalid_origin", 400);
  try {
    const check = await requireMember(request);
    if (!check.ok) return check.response;
    await deleteDiscordLink(check.session.email);
    const profile = await ensureMemberProfile({
      email: check.session.email,
      discordUsername: null,
    });
    return withCookie(json({ ok: true, slug: profile?.slug ?? null }), check.setCookie);
  } catch (error) {
    console.error("[discord] unlink failed:", error);
    return apiError("server_error", 502, "Couldn't unlink Discord. Please try again.");
  }
};
