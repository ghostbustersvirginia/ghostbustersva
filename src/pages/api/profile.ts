/**
 * Member profiles (PRD 024, R3, R10). Members only; only the owner can edit.
 *  GET   ?slug=<slug|me>  → { ok, profile }
 *  PATCH { slug }         → { ok, profile }; slug null goes back to the default
 */
import type { APIRoute } from "astro";
import { getDb } from "../../lib/db/client";
import { findProfileBySlug, updateSlug } from "../../lib/db/profiles";
import {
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
import { ensureMemberProfile, toProfileView } from "../../lib/member-calendar/server/profiles";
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
        ? await ensureMemberProfile({ email, googleName: name })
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
    const data = (await request.json()) as { slug?: unknown };
    if (data.slug !== null && typeof data.slug !== "string") throw new Error("bad slug");
    body = { slug: data.slug };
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
    await ensureMemberProfile({ email, googleName: name });
    const result = await updateSlug(db, email, body.slug);
    if (!result.ok) {
      switch (result.error) {
        case "not_found":
          return unavailable();
        case "slug_invalid":
          return apiError("slug_invalid", 400, SLUG_PROBLEMS[result.problem]);
        case "slug_taken":
          return apiError("slug_taken", 409, "Another member has that address.");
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
    return withCookie(
      json({
        ok: true,
        profile: await toProfileView(result.profile, email),
      } satisfies ProfileResponse),
      check.setCookie,
    );
  } catch (error) {
    return serverError("profile PATCH", error);
  }
};
