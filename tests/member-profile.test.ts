/**
 * PRD 024 phase 1: Discord linking (R1), profile records (R2) and addresses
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
// Linking needs Redis to be configured; the name cache is a spy.
const saveMemberName = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  getRedis: () => ({}),
  saveMemberName,
}));
const pending = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock("@vercel/functions", () => ({ waitUntil: (p: Promise<unknown>) => pending.push(p) }));
const renameOnUpcomingEvents = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../src/lib/member-calendar/server/profile-rename", () => ({ renameOnUpcomingEvents }));
vi.mock("../src/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ limited: false }),
  getIp: () => "1.2.3.4",
}));

import { eq } from "drizzle-orm";
import { discordLinks, memberProfileChanges, memberProfiles } from "../src/lib/db/schema";
import {
  ensureProfile,
  findEffectiveName,
  findProfileByEmail,
  findSlugsByEmail,
  isUniqueViolation,
  updateProfile,
  updateSlug,
} from "../src/lib/db/profiles";
import {
  changeAllowance,
  clubMidnight,
  displayNameKey,
  displayNameProblem,
  normalizeDisplayName,
  discordSlug,
  generatedSlug,
  newProfileId,
  slugCandidate,
  slugProblem,
} from "../src/lib/member-calendar/profile";
import { requireMember } from "../src/lib/member-calendar/server/http";
import { lookupProfileSlugs } from "../src/lib/member-calendar/server/profiles";
import {
  decodeSession,
  encodeSession,
  newSession,
  SESSION_COOKIE,
  sessionCookieHeader,
} from "../src/lib/member-calendar/server/session";
import {
  readReturnPath,
  redirectToCalendar,
  safeReturnPath,
} from "../src/lib/member-calendar/server/discord-link-flow";
import { GET as getProfile, PATCH as patchProfile } from "../src/pages/api/profile";
import { POST as unlink } from "../src/pages/api/auth/discord/unlink";
import { createTestDb, type TestDb } from "./helpers/test-db";

const ORIGIN = "https://ghostbustersva.com";

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  env.discord = true;
  pending.length = 0;
  saveMemberName.mockClear();
  renameOnUpcomingEvents.mockClear();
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

/* --- Discord optional (R1) -------------------------------------------------- */

describe("requireMember and Discord (R1)", () => {
  it("lets a member without a link through", async () => {
    expect((await requireMember(memberRequest("/api/calendar/events", "egon@gmail.com"))).ok).toBe(
      true,
    );
  });

  it("lets a linked member through", async () => {
    await link("egon@gmail.com", "spengler");
    expect((await requireMember(memberRequest("/x", "egon@gmail.com"))).ok).toBe(true);
  });

  it("doesn't read the Discord link at all, so a failed lookup changes nothing", async () => {
    await pg.close();
    pg = await createTestDb();
    await pg.db.execute("drop table discord_links cascade");
    expect((await requireMember(memberRequest("/x", "egon@gmail.com"))).ok).toBe(true);
  });
});

describe("POST /api/auth/discord/unlink (R1.3)", () => {
  const post = (email: string, origin = ORIGIN) =>
    call(
      unlink,
      memberRequest("/api/auth/discord/unlink", email, { method: "POST", headers: { origin } }),
    );

  it("removes the link and moves a default address back to a generated one", async () => {
    await link("egon@gmail.com", "spengler");
    const before = await call(getProfile, memberRequest("/api/profile?slug=me", "egon@gmail.com"));
    expect((await before.json()).profile.slug).toBe("spengler");

    const res = await post("egon@gmail.com");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.slug).toMatch(/^member-/);
    expect(await pg.db.select().from(discordLinks)).toEqual([]);
    const after = await call(getProfile, memberRequest("/api/profile?slug=me", "egon@gmail.com"));
    expect((await after.json()).profile).toMatchObject({ slug: body.slug, discordUsername: null });
  });

  it("keeps an address the member set", async () => {
    await link("egon@gmail.com", "spengler");
    await call(getProfile, memberRequest("/api/profile?slug=me", "egon@gmail.com"));
    await pg.db
      .update(memberProfiles)
      .set({ slug: "egon", customSlug: true })
      .where(eq(memberProfiles.memberEmail, "egon@gmail.com"));
    expect((await (await post("egon@gmail.com")).json()).slug).toBe("egon");
  });

  it("is fine without a link, and needs a member from this site", async () => {
    expect((await post("egon@gmail.com")).status).toBe(200);
    const anon = await call(
      unlink,
      new Request(`${ORIGIN}/api/auth/discord/unlink`, {
        method: "POST",
        headers: { origin: ORIGIN },
      }),
    );
    expect(anon.status).toBe(401);
    expect((await post("egon@gmail.com", "https://evil.example")).status).toBe(400);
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

  it("members only; Discord optional, with a generated address without it", async () => {
    const anon = await call(getProfile, new Request(`${ORIGIN}/api/profile?slug=me`));
    expect(anon.status).toBe(401);
    const unlinked = await call(getProfile, memberRequest("/api/profile?slug=me", "new@gmail.com"));
    expect(unlinked.status).toBe(200);
    const { profile } = await unlinked.json();
    expect(profile).toMatchObject({ own: true, discordUsername: null });
    expect(profile.slug).toMatch(/^member-/);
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

/* --- Phase 2: display names (R4) --------------------------------------------- */

describe("display name rules (R4.1, R4.2)", () => {
  it("trims and collapses whitespace, non-breaking spaces included", () => {
    expect(normalizeDisplayName("  Peter \u00a0\t Venkman \n")).toBe("Peter Venkman");
  });
  it("applies NFC, so composed and decomposed forms match", () => {
    expect(normalizeDisplayName("Jose\u0301")).toBe("José");
    expect(displayNameKey(normalizeDisplayName("JOSE\u0301"))).toBe("josé");
  });
  it.each([
    ["Peter Venkman", null],
    ["Al", null],
    ["李", "too_short"],
    ["a".repeat(61), "too_long"],
    ["Pe\u200bter", "characters"],
    ["--", "no_letters"],
    ["R2", null],
  ])("%s → %s", (name, problem) => {
    expect(displayNameProblem(name)).toBe(problem);
  });
});

describe("updateProfile with display names (R2.5, R4)", () => {
  const EGON = "egon@gmail.com";
  const day = (d: number, h = 15) => new Date(Date.UTC(2027, 0, d, h));

  beforeEach(async () => {
    await link(EGON, "spengler");
    await ensureProfile(pg.db, { email: EGON, googleName: "Egon Spengler" });
  });

  it("saves the normalized name and makes it the effective name", async () => {
    const result = await updateProfile(pg.db, EGON, { displayName: "  Dr.   Egon " });
    expect(result).toMatchObject({ ok: true, profile: { displayName: "Dr. Egon" } });
    expect(await findEffectiveName(pg.db, EGON)).toBe("Dr. Egon");
  });

  it("refuses another member's display name, case ignored (R4.2)", async () => {
    await link("ray@gmail.com", "stantz");
    await ensureProfile(pg.db, { email: "ray@gmail.com", googleName: "Ray Stantz" });
    await updateProfile(pg.db, "ray@gmail.com", { displayName: "Ecto Ray" });
    expect(await updateProfile(pg.db, EGON, { displayName: "ECTO   ray" })).toEqual({
      ok: false,
      error: "name_taken",
    });
  });

  it("allows another member's Google name (R4.2)", async () => {
    await link("ray@gmail.com", "stantz");
    await ensureProfile(pg.db, { email: "ray@gmail.com", googleName: "Ray Stantz" });
    expect(await updateProfile(pg.db, EGON, { displayName: "Ray Stantz" })).toMatchObject({
      ok: true,
    });
  });

  it("refuses an invalid name", async () => {
    expect(await updateProfile(pg.db, EGON, { displayName: "!!" })).toMatchObject({
      ok: false,
      error: "name_invalid",
      problem: "no_letters",
    });
  });

  it("an empty name goes back to the Google name, and counts (R4.6)", async () => {
    await updateProfile(pg.db, EGON, { displayName: "Egon" }, day(1));
    expect(await updateProfile(pg.db, EGON, { displayName: "  " }, day(2))).toMatchObject({
      ok: true,
      profile: { displayName: null },
    });
    expect(await findEffectiveName(pg.db, EGON)).toBe("Egon Spengler");
    const counted = await pg.db
      .select()
      .from(memberProfileChanges)
      .where(eq(memberProfileChanges.counted, true));
    expect(counted).toMatchObject([{ field: "display_name", oldValue: "Egon", newValue: null }]);
  });

  it("frees a name for others once cleared", async () => {
    await updateProfile(pg.db, EGON, { displayName: "Egon" });
    await updateProfile(pg.db, EGON, { displayName: null });
    await link("ray@gmail.com", "stantz");
    await ensureProfile(pg.db, { email: "ray@gmail.com" });
    expect(await updateProfile(pg.db, "ray@gmail.com", { displayName: "egon" })).toMatchObject({
      ok: true,
    });
  });

  it("one save of both fields is one submission (R2.5)", async () => {
    await updateProfile(pg.db, EGON, { displayName: "Egon", slug: "egon" }, day(1));
    await updateProfile(pg.db, EGON, { displayName: "Egon S", slug: "egon-s" }, day(2));
    const rows = await pg.db.select().from(memberProfileChanges);
    expect(rows).toHaveLength(4);
    const allowance = await import("../src/lib/db/profiles").then((m) =>
      m.profileAllowance(pg.db, rows[0].profileId, day(2, 16).getTime()),
    );
    expect(allowance.remaining).toBe(2);
  });

  it("a name change counts against the limit like any other", async () => {
    await updateProfile(pg.db, EGON, { displayName: "Egon" }, day(1));
    await updateProfile(pg.db, EGON, { displayName: "Egon 2" }, day(1, 16));
    await updateProfile(pg.db, EGON, { displayName: "Egon 3" }, day(1, 17));
    await updateProfile(pg.db, EGON, { displayName: "Egon 4" }, day(1, 18));
    expect(await updateProfile(pg.db, EGON, { displayName: "Egon 5" }, day(2))).toMatchObject({
      ok: false,
      error: "change_limited",
    });
  });

  it("the same name again is no change", async () => {
    await updateProfile(pg.db, EGON, { displayName: "Egon" });
    expect(await updateProfile(pg.db, EGON, { displayName: " Egon " })).toMatchObject({
      ok: true,
      changed: false,
    });
  });

  it("newGoogleName fills a new profile only, never overwrites the Google name", async () => {
    await updateProfile(pg.db, EGON, { displayName: "Dr. Egon" });
    await ensureProfile(pg.db, { email: EGON, newGoogleName: "Dr. Egon" });
    expect((await findProfileByEmail(pg.db, EGON))?.googleName).toBe("Egon Spengler");
    const fresh = await ensureProfile(pg.db, { email: "new@gmail.com", newGoogleName: "New" });
    expect(fresh.googleName).toBe("New");
  });
});

describe("the effective name in the session (R4.3, R4.4)", () => {
  it("a membership re-check picks up a display name set elsewhere", async () => {
    await link("egon@gmail.com", "spengler");
    await ensureProfile(pg.db, { email: "egon@gmail.com", googleName: "Egon Spengler" });
    await updateProfile(pg.db, "egon@gmail.com", { displayName: "Dr. Egon" });
    // A cookie last checked long ago, still carrying the Google name.
    const stale = {
      ...newSession({
        email: "egon@gmail.com",
        name: "Egon Spengler",
        isOrganizer: false,
        canEditEvents: false,
      }),
      checkedAt: 1,
    };
    const request = new Request(ORIGIN, {
      headers: { cookie: `${SESSION_COOKIE}=${encodeSession(stale, "test-secret")}` },
    });
    const check = await requireMember(request);
    expect(check.ok && check.session.name).toBe("Dr. Egon");
    expect(check.ok && check.setCookie).toBeTruthy();
  });
});

describe("PATCH /api/profile with a display name", () => {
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
    await ensureProfile(pg.db, { email: "egon@gmail.com", googleName: "Egon Spengler" });
  });

  it("reissues the cookie, updates the name cache and renames RSVPs", async () => {
    const res = await patch({ displayName: "Dr.  Egon" });
    expect(res.status).toBe(200);
    expect((await res.json()).profile).toMatchObject({ name: "Dr. Egon", displayName: "Dr. Egon" });
    const cookie = res.headers.get("set-cookie")!.split(";")[0].split("=").slice(1).join("=");
    expect(decodeSession(cookie, "test-secret")?.name).toBe("Dr. Egon");
    expect(saveMemberName).toHaveBeenCalledWith("egon@gmail.com", "Dr. Egon");
    await Promise.all(pending);
    expect(renameOnUpcomingEvents).toHaveBeenCalledWith("egon@gmail.com", "Dr. Egon");
  });

  it("a slug-only save leaves the name alone", async () => {
    const res = await patch({ slug: "egon" });
    expect(res.status).toBe(200);
    expect(renameOnUpcomingEvents).not.toHaveBeenCalled();
    expect(saveMemberName).not.toHaveBeenCalled();
  });

  it("clearing goes back to the Google name everywhere (R4.6)", async () => {
    await patch({ displayName: "Dr. Egon" });
    renameOnUpcomingEvents.mockClear();
    // The browser now holds the cookie with the display name.
    const session = newSession({
      email: "egon@gmail.com",
      name: "Dr. Egon",
      isOrganizer: false,
      canEditEvents: false,
    });
    const res = await call(
      patchProfile,
      new Request(`${ORIGIN}/api/profile`, {
        method: "PATCH",
        body: JSON.stringify({ displayName: null }),
        headers: {
          origin: ORIGIN,
          cookie: `${SESSION_COOKIE}=${encodeSession(session, "test-secret")}`,
        },
      }),
    );
    expect((await res.json()).profile.name).toBe("Egon Spengler");
    expect(renameOnUpcomingEvents).toHaveBeenCalledWith("egon@gmail.com", "Egon Spengler");
  });

  it("409 for a taken name, 400 for an invalid one or an empty request", async () => {
    await link("ray@gmail.com", "stantz");
    await ensureProfile(pg.db, { email: "ray@gmail.com" });
    await updateProfile(pg.db, "ray@gmail.com", { displayName: "Ray" });
    expect((await patch({ displayName: "ray" })).status).toBe(409);
    expect((await patch({ displayName: "!!" })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ displayName: 3 })).status).toBe(400);
  });
});

describe("profile addresses for attendee links (R9.2)", () => {
  it("maps emails with a profile to their slug, case ignored", async () => {
    await link("egon@gmail.com", "spengler");
    await ensureProfile(pg.db, { email: "egon@gmail.com", googleName: "Egon" });
    const slugs = await findSlugsByEmail(pg.db, [
      "Egon@Gmail.com",
      "nobody@gmail.com",
      "egon@gmail.com",
    ]);
    expect([...slugs]).toEqual([["egon@gmail.com", "spengler"]]);
    expect(await findSlugsByEmail(pg.db, [])).toEqual(new Map());
  });

  it("an empty map when the lookup fails, so names just aren't linked", async () => {
    await pg.db.execute("drop table member_profiles cascade");
    expect(await lookupProfileSlugs(["egon@gmail.com"])).toEqual(new Map());
  });
});
