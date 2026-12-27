/**
 * Shared pieces of the "Link Discord" routes (PRD 010, R1): the browser-bound
 * state cookie and the redirect back with a status for the UI. The member goes
 * back to the member page they started from (PRD 024, R1.1), or the calendar.
 */
import type { DiscordLinkStatus } from "../types";

export const DISCORD_STATE_COOKIE = "gbva_discord_state";
export const DISCORD_RETURN_COOKIE = "gbva_discord_return";
const STATE_COOKIE_PATH = "/api/auth/discord";
export const CALENDAR_PATH = "/members/calendar";

function isSecureRequest(request: Request): boolean {
  const url = new URL(request.url);
  return url.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
}

function cookie(request: Request, value: string, maxAge: number, name = DISCORD_STATE_COOKIE) {
  // SameSite=Lax: the callback is a top-level GET navigation from discord.com.
  const parts = [
    `${name}=${value}`,
    `Path=${STATE_COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (isSecureRequest(request)) parts.push("Secure");
  return parts.join("; ");
}

export const stateCookieHeader = (request: Request, state: string, maxAge: number) =>
  cookie(request, state, maxAge);

/** Clears the state cookie and the return-path cookie. */
export const clearStateCookieHeader = (request: Request) => cookie(request, "", 0);
export const clearReturnCookieHeader = (request: Request) =>
  cookie(request, "", 0, DISCORD_RETURN_COOKIE);

function readCookie(request: Request, wanted: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === wanted) return rest.join("=") || null;
  }
  return null;
}

export const readStateCookie = (request: Request) => readCookie(request, DISCORD_STATE_COOKIE);

/**
 * A same-site member page to come back to (PRD 024, R1.1): a path under
 * /members/, never another origin. Anything else means the calendar.
 */
export function safeReturnPath(value: string | null | undefined): string | null {
  if (!value) return null;
  let path = value;
  try {
    path = decodeURIComponent(value);
  } catch {
    return null;
  }
  if (!/^\/members\/[A-Za-z0-9._~\-/?=&%]*$/.test(path) || path.includes("//")) return null;
  return path;
}

export const returnCookieHeader = (request: Request, path: string, maxAge: number) =>
  cookie(request, encodeURIComponent(path), maxAge, DISCORD_RETURN_COOKIE);

export const readReturnPath = (request: Request) =>
  safeReturnPath(readCookie(request, DISCORD_RETURN_COOKIE));

/**
 * 302 back with `?discord=<status>` (R1.3): to `path` when given, else to the
 * page in the return cookie, else the calendar.
 */
export function redirectToCalendar(
  request: Request,
  status: DiscordLinkStatus,
  setCookies: string[] = [],
  path: string | null = readReturnPath(request),
): Response {
  const location = new URL(path ?? CALENDAR_PATH, request.url);
  location.searchParams.set("discord", status);
  return redirectTo(location.toString(), setCookies);
}

export function redirectTo(location: string, setCookies: string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "private, no-store" });
  for (const c of setCookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}
