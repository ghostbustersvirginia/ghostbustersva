/**
 * Member profiles (PRD 024, R3, R4, R10). Members only; only the owner can edit.
 *  GET   ?slug=<slug|me>          → { ok, profile }
 *  PATCH { slug?, displayName? }  → { ok, profile }; null goes back to the default
 *
 * A new display name is the member's name everywhere (R4.3): the save reissues
 * the session cookie, updates the name cache, and renames the member on their
 * upcoming RSVPs after the response (R4.5).
 */
import type { APIRoute } from "astro";
import { waitUntil } from "@vercel/functions";
import { getDb } from "../../lib/db/client";
import { findProfileBySlug, updateProfile } from "../../lib/db/profiles";
import {
  DISPLAY_NAME_PROBLEMS,
  SLUG_PROBLEMS,
  type ProfileResponse,
  type ProfileUpdateRequest,
} from "../../lib/member-calendar/profile";
import {
  apiError,
  isAllowedOrigin,
  json,
  requireMember,
  serverError,
  withCookie,
} from "../../lib/member-calendar/server/http";
import { memberEnv } from "../../lib/member-calendar/server/env";
import { renameOnUpcomingEvents } from "../../lib/member-calendar/server/profile-rename";
import {
  effectiveName,
  ensureMemberProfile,
  toProfileView,
} from "../../lib/member-calendar/server/profiles";
import { sessionCookieHeader } from "../../lib/member-calendar/server/session";
import { saveMemberName } from "../../lib/member-calendar/server/store";
import { checkRateLimit } from "../../lib/rate-limit";

export const prerender = false;

const unavailable = () =>
  apiError("profiles_unavailable", 503, "Profiles aren't available right now. Try again later.");

export const GET: APIRoute = async ({ request }) => {
  const slug = new URL(request.url).searchParams.get("slug")?.trim() ?? "";
  if (!slug) return apiError("invalid_request", 400);
  try {
    const check = await requireMember(request);
    if (!check.ok) return check.response;
    const db = getDb();
    if (!db) return unavailable();

    const { email, name } = check.session;
    const row =
      slug.toLowerCase() === "me"
        ? await ensureMemberProfile({ email, newGoogleName: name })
        : await findProfileBySlug(db, slug);
    if (!row) {
      // Never hints at whether the address used to exist (R3.7).
      return slug.toLowerCase() === "me"
        ? unavailable()
        : apiError("not_found", 404, "No member at this address.");
    }
    return withCookie(
      json({ ok: true, profile: await toProfileView(row, email) } satisfies ProfileResponse),
      check.setCookie,
    );
  } catch (error) {
    return serverError("profile GET", error);
  }
};

export const PATCH: APIRoute = async ({ request }) => {
  if (!isAllowedOrigin(request)) return apiError("invalid_origin", 400);

  let body: ProfileUpdateRequest;
  try {
    const data = (await request.json()) as Record<string, unknown>;
    const field = (value: unknown) => {
      if (value === undefined || value === null || typeof value === "string") return value;
      throw new Error("bad field");
    };
    body = { slug: field(data.slug), displayName: field(data.displayName) };
    if (body.slug === undefined && body.displayName === undefined) throw new Error("empty");
  } catch {
    return apiError("invalid_request", 400);
  }

  try {
    const check = await requireMember(request);
    if (!check.ok) return check.response;
    const db = getDb();
    if (!db) return unavailable();

    const { email, name } = check.session;
    const { limited } = await checkRateLimit(`profile-save:${email}`, {
      max: 20,
      windowMinutes: 60,
    });
    if (limited) return apiError("rate_limited", 429, "Too many saves. Try again in an hour.");

    // A member signed in before profiles shipped may not have one yet.
    await ensureMemberProfile({ email, newGoogleName: name });
    const result = await updateProfile(db, email, body);
    if (!result.ok) {
      switch (result.error) {
        case "not_found":
          return unavailable();
        case "slug_invalid":
          return apiError("slug_invalid", 400, SLUG_PROBLEMS[result.problem]);
        case "slug_taken":
          return apiError("slug_taken", 409, "Another member has that address.");
        case "name_invalid":
          return apiError("name_invalid", 400, DISPLAY_NAME_PROBLEMS[result.problem]);
        case "name_taken":
          return apiError("name_taken", 409, "Another member uses that name.");
        case "change_limited":
          return json(
            {
              ok: false,
              error: "change_limited",
              message: "You've used your 3 profile changes. You can change it again later.",
              allowance: result.allowance,
            },
            429,
          );
      }
    }
    let setCookie = check.setCookie;
    const newName = effectiveName(result.profile);
    if (newName !== name) {
      // Everywhere from now on (R4.3, R4.4): this session, the name cache…
      const session = { ...check.session, name: newName };
      setCookie = sessionCookieHeader(session, memberEnv.sessionSecret(), request);
      await saveMemberName(email, newName);
      // …and the member's upcoming RSVPs, after the response (R4.5, R4.6).
      waitUntil(
        renameOnUpcomingEvents(email, newName).catch((error) => {
          console.error("[profile] renaming RSVPs failed:", error);
        }),
      );
    }
    return withCookie(
      json({
        ok: true,
        profile: await toProfileView(result.profile, email),
      } satisfies ProfileResponse),
      setCookie,
    );
  } catch (error) {
    return serverError("profile PATCH", error);
  }
};
