/**
 * Starts "Link Discord" (PRD 010, R1.2): a top-level navigation from a member
 * page. Issues a single-use state bound to the member's email and to this
 * browser (cookie), then redirects to Discord. `?return=/members/...` names the
 * page to come back to (PRD 024, R1.1).
 */
import type { APIRoute } from "astro";
import {
  clearReturnCookieHeader,
  clearStateCookieHeader,
  redirectTo,
  redirectToCalendar,
  returnCookieHeader,
  safeReturnPath,
  stateCookieHeader,
} from "../../../../lib/member-calendar/server/discord-link-flow";
import {
  discordAuthorizeUrl,
  discordRedirectUri,
} from "../../../../lib/member-calendar/server/discord-oauth";
import {
  createOAuthState,
  discordLinkingEnabled,
  OAUTH_STATE_TTL_SECONDS,
} from "../../../../lib/member-calendar/server/discord-store";
import { requireMember } from "../../../../lib/member-calendar/server/http";
import { checkRateLimit, getIp } from "../../../../lib/rate-limit";

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  const back = safeReturnPath(new URL(request.url).searchParams.get("return"));
  if (!discordLinkingEnabled()) return redirectToCalendar(request, "unavailable", [], back);

  const { limited } = await checkRateLimit(`discord-link:${getIp(request)}`, { max: 20 });
  if (limited) return redirectToCalendar(request, "error", [], back);

  try {
    // A member without a link is exactly who this is for (PRD 024, R1.2).
    const check = await requireMember(request, { allowUnlinked: true });
    // Signed out or no longer a member: the page shows the sign-in state.
    if (!check.ok) return redirectToCalendar(request, "expired", [], back);

    const state = await createOAuthState(check.session.email);
    const cookies = [
      stateCookieHeader(request, state, OAUTH_STATE_TTL_SECONDS),
      back
        ? returnCookieHeader(request, back, OAUTH_STATE_TTL_SECONDS)
        : clearReturnCookieHeader(request),
    ];
    if (check.setCookie) cookies.push(check.setCookie);
    return redirectTo(discordAuthorizeUrl(state, discordRedirectUri(request)), cookies);
  } catch (error) {
    console.error("[discord] link start failed:", error);
    return redirectToCalendar(request, "error", [clearStateCookieHeader(request)], back);
  }
};
