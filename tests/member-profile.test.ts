/**
 * PRD 024 phase 1: Discord required (R1), profile records (R2) and addresses
 * (R3), with the profile API (R10). Neon is an in-memory PGlite database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ discord: true }));
vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: {
    membersGroup: () => "all-members@ghostbustersva.com",
    organizersGroup: () => "officers@ghostbustersva.com",
    eventEditorsGroup: () => "officers@ghostbustersva.com",
    sessionSecret: () => "test-secret",
    membershipTtlMinutes: () => 720,
    siteOrigin: () => "https://ghostbustersva.com",
    discordEnabled: () => env.discord,
  },
}));
vi.mock("../src/lib/member-calendar/server/google-api", () => ({
  isGroupMember: async () => true,
}));
// Linking needs Redis to be configured; nothing here reads it.
vi.mock("../src/lib/member-calendar/server/store", () => ({ getRedis: () => ({}) }));
vi.mock("../src/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ limited: false }),
  getIp: () => "1.2.3.4",
}));

import { eq } from "drizzle-orm";
import { discordLinks, memberProfileChanges, memberProfiles } from "../src/lib/db/schema";
import {
  ensureProfile,
  findProfileByEmail,
  isUniqueViolation,
  updateSlug,
} from "../src/lib/db/profiles";
import {
  changeAllowance,
  clubMidnight,
  discordSlug,
  generatedSlug,
  newProfileId,
  slugCandidate,
  slugProblem,
} from "../src/lib/member-calendar/profile";
import { requireMember } from "../src/lib/member-calendar/server/http";
import { newSession, sessionCookieHeader } from "../src/lib/member-calendar/server/session";
import {
  readReturnPath,
  redirectToCalendar,
  safeReturnPath,
} from "../src/lib/member-calendar/server/discord-link-flow";
import { GET as getProfile, PATCH as patchProfile } from "../src/pages/api/profile";
import { createTestDb, type TestDb } from "./helpers/test-db";

const ORIGIN = "https://ghostbustersva.com";

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  env.discord = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await pg.close();
  vi.restoreAllMocks();
});

async function link(email: string, username: string, id = `d-${username}`) {
  await pg.db
    .insert(discordLinks)
    .values({ memberEmail: email, discordId: id, username, linkedAt: new Date() });
}

function cookieFor(email: string, name = "Egon Spengler") {
  const session = newSession({ email, name, isOrganizer: false, canEditEvents: false });
  const header = sessionCookieHeader(session, "test-secret", new Request(ORIGIN));
  return header.split(";")[0];
}

const memberRequest = (url: string, email: string, init: RequestInit = {}) =>
  new Request(new URL(url, ORIGIN), {
    ...init,
    headers: { cookie: cookieFor(email), origin: ORIGIN, ...(init.headers ?? {}) },
  });

const call = (route: unknown, request: Request) =>
  (route as (ctx: { request: Request }) => Promise<Response>)({ request });

/* --- Shared rules ----------------------------------------------------------- */

describe("profile IDs (R2.1)", () => {
  it("are 10 base32 characters and differ each time", () => {
    const ids = new Set(Array.from({ length: 50 }, newProfileId));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[a-z2-7]{10}$/);
  });
});

describe("custom slugs (R3.5)", () => {
  it.each([
    ["egon", null],
    ["egon.spengler", null],
    ["e-s_2", null],
    ["ab", "too_short"],
    ["a".repeat(33), "too_long"],
    ["egon!", "characters"],
    ["Egon", "characters"],
    ["-egon", "edges"],
    ["egon.", "edges"],
    ["egon..s", "punctuation"],
    ["egon-_s", "punctuation"],
    ["edit", "reserved"],
    ["officers", "reserved"],
    ["member-abc", "reserved"],
  ])("%s → %s", (slug, problem) => {
    expect(slugProblem(slug)).toBe(problem);
  });
});

describe("default slugs (R3.2, R3.3)", () => {
  it("lowercases the Discord username", () => {
    expect(discordSlug("Spengler", "abcdefghij")).toBe("spengler");
  });
  it("falls back to the generated slug for a reserved or odd username", () => {
    expect(discordSlug("me", "abcdefghij")).toBe("member-abcdefghij");
    expect(discordSlug("bad name", "abcdefghij")).toBe("member-abcdefghij");
    expect(generatedSlug("abcdefghij")).toBe("member-abcdefghij");
  });
  it("numbers clashes within 32 characters", () => {
    expect(slugCandidate("egon", 1)).toBe("egon");
    expect(slugCandidate("egon", 2)).toBe("egon-2");
    expect(slugCandidate("a".repeat(32), 12)).toBe(`${"a".repeat(29)}-12`);
  });
});

describe("change limit (R2.5)", () => {
  const at = (iso: string) => Date.parse(iso);

  it("midnight Eastern, in winter and summer", () => {
    expect(new Date(clubMidnight("2027-01-11")).toISOString()).toBe("2027-01-11T05:00:00.000Z");
    expect(new Date(clubMidnight("2027-07-11")).toISOString()).toBe("2027-07-11T04:00:00.000Z");
  });

  it("counts down, on any days", () => {
    expect(changeAllowance([], at("2027-01-01T12:00:00Z"))).toEqual({
      remaining: 3,
      reopensAt: null,
    });
    expect(changeAllowance([at("2027-01-01T15:00:00Z")], at("2027-01-05T12:00:00Z"))).toEqual({
      remaining: 2,
      reopensAt: null,
    });
  });

  it("saves on the 1st, 3rd and 4th reopen on the 11th", () => {
    const saves = ["2027-01-01T15:00:00Z", "2027-01-03T15:00:00Z", "2027-01-04T15:00:00Z"].map(at);
    expect(changeAllowance(saves, at("2027-01-10T23:00:00Z"))).toEqual({
      remaining: 0,
      reopensAt: "2027-01-11T05:00:00.000Z",
    });
    expect(changeAllowance(saves, at("2027-01-11T05:00:00Z"))).toEqual({
      remaining: 3,
      reopensAt: null,
    });
  });

  it("uses the Eastern date of the third save, not UTC's", () => {
    // 11pm Eastern on the 4th is already the 5th in UTC.
    const saves = ["2027-01-04T10:00:00Z", "2027-01-04T11:00:00Z", "2027-01-05T04:00:00Z"].map(at);
    expect(changeAllowance(saves, at("2027-01-06T00:00:00Z")).reopensAt).toBe(
      "2027-01-11T05:00:00.000Z",
    );
  });

  it("starts a new allowance after reopening", () => {
    const saves = [
      "2027-01-01T15:00:00Z",
      "2027-01-01T16:00:00Z",
      "2027-01-01T17:00:00Z",
      "2027-01-09T15:00:00Z",
    ].map(at);
    expect(changeAllowance(saves, at("2027-01-09T16:00:00Z"))).toEqual({
      remaining: 2,
      reopensAt: null,
    });
  });
});

/* --- Profile records -------------------------------------------------------- */

describe("ensureProfile (R2.3, R3.2–R3.4)", () => {
  it("creates a profile at the Discord username", async () => {
    await link("egon@gmail.com", "Spengler");
    const row = await ensureProfile(pg.db, { email: "Egon@Gmail.com", googleName: "Egon" });
    expect(row).toMatchObject({
      email: "egon@gmail.com",
      slug: "spengler",
      customSlug: false,
      googleName: "Egon",
      discordUsername: "Spengler",
    });
    expect(row.id).toMatch(/^[a-z2-7]{10}$/);
  });

  it("without Discord, uses the generated slug", async () => {
    const row = await ensureProfile(pg.db, { email: "ray@gmail.com", googleName: "Ray" });
    expect(row.slug).toBe(generatedSlug(row.id));
  });

  it("numbers a slug another profile has", async () => {
    await pg.db.insert(memberProfiles).values({
      id: "aaaaaaaaaa",
      memberEmail: "other@gmail.com",
      slug: "spengler",
      customSlug: true,
    });
    const row = await ensureProfile(pg.db, {
      email: "egon@gmail.com",
      discordUsername: "spengler",
    });
    expect(row.slug).toBe("spengler-2");
  });

  it("keeps the ID, refreshes the Google name, and follows a new Discord username", async () => {
    const first = await ensureProfile(pg.db, { email: "egon@gmail.com", googleName: "Egon" });
    const second = await ensureProfile(pg.db, {
      email: "egon@gmail.com",
      googleName: "Egon S",
      discordUsername: "spengler",
    });
    expect(second.id).toBe(first.id);
    expect(second.googleName).toBe("Egon S");
    expect(second.slug).toBe("spengler");
    const changes = await pg.db.select().from(memberProfileChanges);
    expect(changes).toMatchObject([{ field: "slug", newValue: "spengler", counted: false }]);
  });

  it("doesn't renumber a slug that's already on its base", async () => {
    await pg.db.insert(memberProfiles).values({
      id: "aaaaaaaaaa",
      memberEmail: "other@gmail.com",
      slug: "spengler",
      customSlug: true,
    });
    await ensureProfile(pg.db, { email: "egon@gmail.com", discordUsername: "spengler" });
    const again = await ensureProfile(pg.db, {
      email: "egon@gmail.com",
      discordUsername: "spengler",
    });
    expect(again.slug).toBe("spengler-2");
    expect(await pg.db.select().from(memberProfileChanges)).toHaveLength(0);
  });

  it("leaves a custom slug alone", async () => {
    await ensureProfile(pg.db, { email: "egon@gmail.com", discordUsername: "spengler" });
    await updateSlug(pg.db, "egon@gmail.com", "egon");
    const row = await ensureProfile(pg.db, { email: "egon@gmail.com", discordUsername: "egon2" });
    expect(row.slug).toBe("egon");
  });

  it("two at once make one profile", async () => {
    const [a, b] = await Promise.all([
      ensureProfile(pg.db, { email: "egon@gmail.com" }),
      ensureProfile(pg.db, { email: "egon@gmail.com" }),
    ]);
    expect(a.id).toBe(b.id);
    expect(await pg.db.select().from(memberProfiles)).toHaveLength(1);
  });
});

describe("updateSlug (R2.5, R3.5, R3.6)", () => {
  const EGON = "egon@gmail.com";
  const day = (d: number, h = 15) => new Date(Date.UTC(2027, 0, d, h));

  beforeEach(async () => {
    await link(EGON, "spengler");
    await ensureProfile(pg.db, { email: EGON });
  });

  it("refuses an invalid slug", async () => {
    expect(await updateSlug(pg.db, EGON, "egon!")).toMatchObject({
      ok: false,
      error: "slug_invalid",
      problem: "characters",
    });
  });

  it("refuses another member's slug and Discord username, case ignored", async () => {
    await link("ray@gmail.com", "Stantz");
    await ensureProfile(pg.db, { email: "ray@gmail.com" });
    await link("peter@gmail.com", "venkman");
    expect(await updateSlug(pg.db, EGON, "Stantz")).toMatchObject({ error: "slug_taken" });
    expect(await updateSlug(pg.db, EGON, "venkman")).toMatchObject({ error: "slug_taken" });
  });

  it("allows the member's own Discord username", async () => {
    expect(await updateSlug(pg.db, EGON, "spengler")).toMatchObject({ ok: true });
  });

  it("first custom slug is free; later changes count, 3 then locked", async () => {
    expect(await updateSlug(pg.db, EGON, "egon", day(1))).toMatchObject({ ok: true });
    expect(await updateSlug(pg.db, EGON, "egon2", day(1, 16))).toMatchObject({ ok: true });
    expect(await updateSlug(pg.db, EGON, "egon3", day(3))).toMatchObject({ ok: true });
    expect(await updateSlug(pg.db, EGON, "egon4", day(4))).toMatchObject({ ok: true });
    expect(await updateSlug(pg.db, EGON, "egon5", day(5))).toEqual({
      ok: false,
      error: "change_limited",
      allowance: { remaining: 0, reopensAt: "2027-01-11T05:00:00.000Z" },
    });
    expect(await updateSlug(pg.db, EGON, "egon5", day(11))).toMatchObject({ ok: true });
    const rows = await pg.db
      .select()
      .from(memberProfileChanges)
      .where(eq(memberProfileChanges.counted, true));
    expect(rows).toHaveLength(4);
  });

  it("the same slug again is not a change", async () => {
    await updateSlug(pg.db, EGON, "egon", day(1));
    expect(await updateSlug(pg.db, EGON, " EGON ", day(2))).toMatchObject({
      ok: true,
      changed: false,
    });
  });

  it("clearing goes back to the Discord username, and counts", async () => {
    await updateSlug(pg.db, EGON, "egon", day(1));
    const result = await updateSlug(pg.db, EGON, null, day(2));
    expect(result).toMatchObject({ ok: true, profile: { slug: "spengler", customSlug: false } });
    const [row] = await pg.db
      .select()
      .from(memberProfileChanges)
      .where(eq(memberProfileChanges.newValue, "spengler"));
    expect(row.counted).toBe(true);
  });

  it("a race on the same slug fails cleanly", async () => {
    await link("ray@gmail.com", "stantz");
    await ensureProfile(pg.db, { email: "ray@gmail.com" });
    const results = await Promise.all([
      updateSlug(pg.db, EGON, "ecto"),
      updateSlug(pg.db, "ray@gmail.com", "ecto"),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toMatchObject([{ error: "slug_taken" }]);
  });

  it("recognizes unique violations through Drizzle's wrapper", async () => {
    const error = await pg.db
      .insert(memberProfiles)
      .values({ id: "zzzzzzzzzz", memberEmail: EGON, slug: "other" })
      .catch((e: unknown) => e);
    expect(isUniqueViolation(error, "member_profiles_member_email_key")).toBe(true);
    expect(isUniqueViolation(error, "member_profiles_slug_key")).toBe(false);
  });
});

/* --- Discord required (R1) -------------------------------------------------- */

describe("requireMember and Discord (R1.2)", () => {
  it("refuses a member without a link", async () => {
    const check = await requireMember(memberRequest("/api/calendar/events", "egon@gmail.com"));
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.response.status).toBe(403);
    expect(await check.response.json()).toMatchObject({ error: "discord_required" });
  });

  it("lets a linked member through", async () => {
    await link("egon@gmail.com", "spengler");
    expect((await requireMember(memberRequest("/x", "egon@gmail.com"))).ok).toBe(true);
  });

  it("lets the session and link routes through without a link", async () => {
    const check = await requireMember(memberRequest("/x", "egon@gmail.com"), {
      allowUnlinked: true,
    });
    expect(check.ok).toBe(true);
  });

  it("doesn't apply when Discord linking is off (R1.5)", async () => {
    env.discord = false;
    expect((await requireMember(memberRequest("/x", "egon@gmail.com"))).ok).toBe(true);
  });

  it("lets members through when the lookup fails (R10.4)", async () => {
    await pg.close();
    pg = await createTestDb();
    await pg.db.execute("drop table discord_links cascade");
    expect((await requireMember(memberRequest("/x", "egon@gmail.com"))).ok).toBe(true);
  });
});

describe("coming back after linking (R1.1)", () => {
  it("accepts member pages only", () => {
    expect(safeReturnPath("/members/u/me")).toBe("/members/u/me");
    expect(safeReturnPath("/members/photos?event=abc")).toBe("/members/photos?event=abc");
    expect(safeReturnPath("%2Fmembers%2Fu%2Fme")).toBe("/members/u/me");
    expect(safeReturnPath("https://evil.example/members/")).toBeNull();
    expect(safeReturnPath("//evil.example/members/")).toBeNull();
    expect(safeReturnPath("/members//evil.example")).toBeNull();
    expect(safeReturnPath("/api/profile")).toBeNull();
    expect(safeReturnPath(null)).toBeNull();
  });

  it("redirects to the page in the return cookie, else the calendar", () => {
    const withCookie = new Request(ORIGIN, {
      headers: { cookie: `gbva_discord_return=${encodeURIComponent("/members/u/me")}` },
    });
    expect(readReturnPath(withCookie)).toBe("/members/u/me");
    expect(redirectToCalendar(withCookie, "linked").headers.get("location")).toBe(
      `${ORIGIN}/members/u/me?discord=linked`,
    );
    expect(redirectToCalendar(new Request(ORIGIN), "linked").headers.get("location")).toBe(
      `${ORIGIN}/members/calendar?discord=linked`,
    );
  });
});

/* --- Profile API (R10) ------------------------------------------------------ */

describe("GET /api/profile", () => {
  beforeEach(async () => {
    await link("egon@gmail.com", "spengler");
    await link("ray@gmail.com", "stantz");
  });

  it("me creates the member's profile and includes the allowance", async () => {
    const res = await call(getProfile, memberRequest("/api/profile?slug=me", "egon@gmail.com"));
    expect(res.status).toBe(200);
    expect((await res.json()).profile).toMatchObject({
      slug: "spengler",
      name: "Egon Spengler",
      discordUsername: "spengler",
      own: true,
      allowance: { remaining: 3, reopensAt: null },
    });
  });

  it("another member's profile, without the allowance", async () => {
    await ensureProfile(pg.db, { email: "ray@gmail.com", googleName: "Ray Stantz" });
    const res = await call(getProfile, memberRequest("/api/profile?slug=Stantz", "egon@gmail.com"));
    const { profile } = await res.json();
    expect(profile).toMatchObject({ slug: "stantz", name: "Ray Stantz", own: false });
    expect(profile.allowance).toBeUndefined();
  });

  it("404 for an unknown address", async () => {
    const res = await call(getProfile, memberRequest("/api/profile?slug=nobody", "egon@gmail.com"));
    expect(res.status).toBe(404);
  });

  it("members only, and Discord required", async () => {
    const anon = await call(getProfile, new Request(`${ORIGIN}/api/profile?slug=me`));
    expect(anon.status).toBe(401);
    const unlinked = await call(getProfile, memberRequest("/api/profile?slug=me", "new@gmail.com"));
    expect(unlinked.status).toBe(403);
  });
});

describe("PATCH /api/profile", () => {
  const patch = (body: unknown) =>
    call(
      patchProfile,
      memberRequest("/api/profile", "egon@gmail.com", {
        method: "PATCH",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      }),
    );

  beforeEach(async () => {
    await link("egon@gmail.com", "spengler");
    await link("ray@gmail.com", "stantz");
  });

  it("sets a custom slug, even before a profile exists", async () => {
    const res = await patch({ slug: "Egon" });
    expect(res.status).toBe(200);
    expect((await res.json()).profile).toMatchObject({ slug: "egon", customSlug: true });
    expect((await findProfileByEmail(pg.db, "egon@gmail.com"))?.slug).toBe("egon");
  });

  it("reports invalid, taken and malformed requests", async () => {
    expect((await patch({ slug: "x" })).status).toBe(400);
    expect((await patch({ slug: "stantz" })).status).toBe(409);
    expect((await patch({ slug: 5 })).status).toBe(400);
  });

  it("refuses another origin", async () => {
    const res = await call(
      patchProfile,
      memberRequest("/api/profile", "egon@gmail.com", {
        method: "PATCH",
        body: JSON.stringify({ slug: "egon" }),
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(res.status).toBe(400);
  });

  it("429 with the reopening date once the allowance is used", async () => {
    await patch({ slug: "egon" });
    await patch({ slug: "egon-a" });
    await patch({ slug: "egon-b" });
    await patch({ slug: "egon-c" });
    const res = await patch({ slug: "egon-d" });
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.error).toBe("change_limited");
    expect(body.allowance.remaining).toBe(0);
    expect(body.allowance.reopensAt).toEqual(expect.any(String));
  });
});
