/**
 * Request helpers for member calendar API routes (PRD 008, R1.6, R5.10, R8).
 */
import { memberEnv } from "./env";
import { discordLinkingEnabled, hasDiscordLink } from "./discord-store";
import { isGroupMember } from "./google-api";
import { lookupEffectiveName } from "./profiles";
import {
  clearSessionCookieHeader,
  decodeSession,
  needsMembershipRecheck,
  readSessionCookie,
  sessionCookieHeader,
  type MemberSession,
} from "./session";

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "application/json");
  h.set("Cache-Control", "private, no-store");
  return new Response(JSON.stringify(data), { status, headers: h });
}

export function apiError(error: string, status: number, message?: string, headers?: HeadersInit) {
  return json({ ok: false, error, ...(message ? { message } : {}) }, status, headers);
}

/** Same rules as the contact form: site origin, Vercel branch previews, localhost. */
export function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin") ?? "";
  const expected = memberEnv.siteOrigin();
  const requestOrigin = new URL(request.url).origin;
  if (!origin) return false;
  if (origin === requestOrigin || (expected && origin === expected)) return true;
  if (origin.startsWith("http://localhost") || origin.startsWith("http://127.0.0.1")) return true;
  return origin.startsWith("https://gbva-site-git") && origin.endsWith(".vercel.app");
}

export interface MembershipResult {
  isMember: boolean;
  isOrganizer: boolean;
  /** In GBVA_EVENT_EDITORS_GROUP (PRD 018, R1). */
  canEditEvents: boolean;
}

/** A failed lookup counts as "not in the group", and is logged. */
function optionalGroupCheck(group: string, email: string, label: string): Promise<boolean> {
  return isGroupMember(group, email).catch((error) => {
    console.error(`[member-calendar] ${label} check failed:`, error);
    return false;
  });
}

/**
 * Whether `email` is an event editor, checked live. With the default editors
 * group (the organizers group) that's one lookup, shared with the officer check.
 */
function editorCheck(email: string, isOrganizer: Promise<boolean>): Promise<boolean> {
  const editors = memberEnv.eventEditorsGroup();
  return editors.toLowerCase() === memberEnv.organizersGroup().toLowerCase()
    ? isOrganizer
    : optionalGroupCheck(editors, email, "event editor");
}

export async function checkMembership(email: string): Promise<MembershipResult> {
  const organizer = optionalGroupCheck(memberEnv.organizersGroup(), email, "organizer");
  const [isMember, isOrganizer, canEditEvents] = await Promise.all([
    isGroupMember(memberEnv.membersGroup(), email),
    organizer,
    editorCheck(email, organizer),
  ]);
  // Officers count as members even if they aren't in all-members@.
  return { isMember: isMember || isOrganizer, isOrganizer, canEditEvents };
}

export type SessionCheck =
  | { ok: true; session: MemberSession; setCookie: string | null }
  | { ok: false; response: Response };

export interface RequireMemberOptions {
  organizer?: boolean;
  /**
   * Let a member without a linked Discord account through (PRD 024, R1.2): the
   * session and Discord link routes, which a member needs in order to link.
   */
  allowUnlinked?: boolean;
}

/**
 * Reads the session cookie and re-checks membership once MEMBERSHIP_TTL has
 * passed. Removed members lose access at that point (R1.6). While Discord
 * linking is on, a member must have linked an account (PRD 024, R1.2).
 */
export async function requireMember(
  request: Request,
  options: RequireMemberOptions = {},
): Promise<SessionCheck> {
  const cookie = readSessionCookie(request);
  if (!cookie) return { ok: false, response: apiError("unauthorized", 401) };
  const secret = memberEnv.sessionSecret();
  let session = decodeSession(cookie, secret);
  if (!session) return { ok: false, response: apiError("unauthorized", 401) };

  let setCookie: string | null = null;
  if (needsMembershipRecheck(session, memberEnv.membershipTtlMinutes())) {
    const membership = await checkMembership(session.email);
    if (!membership.isMember) {
      return {
        ok: false,
        response: apiError("not_member", 403, undefined, {
          "Set-Cookie": clearSessionCookieHeader(request),
        }),
      };
    }
    // A display name set on another device reaches this one (PRD 024, R4.4).
    const name = await lookupEffectiveName(session.email);
    session = {
      ...session,
      ...(name ? { name } : {}),
      isOrganizer: membership.isOrganizer,
      canEditEvents: membership.canEditEvents,
      checkedAt: Date.now(),
    };
    setCookie = sessionCookieHeader(session, secret, request);
  }

  if (options.organizer && !session.isOrganizer) {
    return { ok: false, response: apiError("forbidden", 403) };
  }
  // A failed lookup (null) lets the member through (PRD 024, R10.4).
  if (!options.allowUnlinked && discordLinkingEnabled()) {
    if ((await hasDiscordLink(session.email)) === false) {
      const headers = setCookie ? { "Set-Cookie": setCookie } : undefined;
      return {
        ok: false,
        response: apiError(
          "discord_required",
          403,
          "Link your Discord account to use the member area.",
          headers,
        ),
      };
    }
  }
  return { ok: true, session, setCookie };
}

/**
 * For routes that change events (PRD 018, R1.4): a member whose editors-group
 * membership is checked live on every call, not taken from the cookie. If the
 * answer differs from the cookie, the cookie is updated so the UI follows.
 */
export async function requireEventEditor(request: Request): Promise<SessionCheck> {
  const check = await requireMember(request);
  if (!check.ok) return check;
  const { email } = check.session;
  const editors = memberEnv.eventEditorsGroup();
  // Unlike the sign-in check, a failed lookup refuses the save rather than
  // being logged and ignored: the caller gets a 502 from serverError.
  const canEditEvents = await isGroupMember(editors, email);
  if (canEditEvents === check.session.canEditEvents) {
    return canEditEvents ? check : { ok: false, response: apiError("forbidden", 403) };
  }
  const session = { ...check.session, canEditEvents };
  const setCookie = sessionCookieHeader(session, memberEnv.sessionSecret(), request);
  if (!canEditEvents) {
    return {
      ok: false,
      response: apiError("forbidden", 403, undefined, { "Set-Cookie": setCookie }),
    };
  }
  return { ok: true, session, setCookie };
}

export function withCookie(response: Response, setCookie: string | null): Response {
  if (setCookie) response.headers.append("Set-Cookie", setCookie);
  return response;
}

/** Logs the real error and returns a generic message (R8). */
export function serverError(context: string, error: unknown): Response {
  console.error(`[member-calendar] ${context}:`, error);
  return apiError("server_error", 502, "Something went wrong talking to Google. Please try again.");
}
