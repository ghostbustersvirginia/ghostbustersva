/**
 * PRD 024 phase 4: birthdays (R5) on the profile, and the officers' list.
 * Neon is an in-memory PGlite database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/member-calendar/server/env", () => ({
  readEnv: () => undefined,
  memberEnv: {
    membersGroup: () => "all-members@ghostbustersva.com",
    organizersGroup: () => "officers@ghostbustersva.com",
    eventEditorsGroup: () => "officers@ghostbustersva.com",
    sessionSecret: () => "test-secret",
    membershipTtlMinutes: () => 720,
    siteOrigin: () => "https://ghostbustersva.com",
    discordEnabled: () => true,
  },
}));
vi.mock("../src/lib/member-calendar/server/google-api", () => ({
  isGroupMember: async () => true,
}));
vi.mock("../src/lib/member-calendar/server/store", () => ({
  getRedis: () => ({}),
  saveMemberName: async () => {},
}));
vi.mock("@vercel/functions", () => ({ waitUntil: () => {} }));
vi.mock("../src/lib/member-calendar/server/profile-rename", () => ({
  renameOnUpcomingEvents: async () => ({}),
}));
vi.mock("../src/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ limited: false }),
  getIp: () => "1.2.3.4",
}));

import { eq } from "drizzle-orm";
import { ensureProfile, listBirthdayProfiles, updateProfile } from "../src/lib/db/profiles";
import { discordLinks, memberProfileChanges } from "../src/lib/db/schema";
import {
  birthdayProblem,
  birthdayValue,
  clubMidnight,
  nextBirthday,
} from "../src/lib/member-calendar/profile";
import { birthdayEntries, birthdaysToCsv } from "../src/lib/member-calendar/server/profiles";
import { newSession, sessionCookieHeader } from "../src/lib/member-calendar/server/session";
import { GET as getBirthdays } from "../src/pages/api/birthdays";
import { GET as getBirthdaysCsv } from "../src/pages/api/birthdays.csv";
import { GET as getProfile, PATCH as patchProfile } from "../src/pages/api/profile";
import { createTestDb, type TestDb } from "./helpers/test-db";

const ORIGIN = "https://ghostbustersva.com";
/** Noon Eastern on a date. */
const noon = (date: string) => new Date(clubMidnight(date) + 12 * 3_600_000);

let pg: TestDb;
beforeEach(async () => {
  pg = await createTestDb();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await pg.close();
  vi.restoreAllMocks();
});

async function member(email: string, username: string, googleName: string) {
  await pg.db
    .insert(discordLinks)
    .values({ memberEmail: email, discordId: `d-${username}`, username, linkedAt: new Date() });
  return ensureProfile(pg.db, { email, googleName });
}

function request(url: string, email: string, init: RequestInit = {}, isOrganizer = false) {
  const session = newSession({ email, name: "Member", isOrganizer, canEditEvents: false });
  const cookie = sessionCookieHeader(session, "test-secret", new Request(ORIGIN)).split(";")[0];
  return new Request(new URL(url, ORIGIN), {
    ...init,
    headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
  });
}

const call = (route: unknown, req: Request) =>
  (route as (ctx: { request: Request }) => Promise<Response>)({ request: req });

const patch = (email: string, body: unknown) =>
  call(
    patchProfile,
    request("/api/profile", email, { method: "PATCH", body: JSON.stringify(body) }),
  );

/* --- Rules ------------------------------------------------------------------ */

describe("birthday rules (R2.1, R5.1)", () => {
  const now = noon("2026-12-27").getTime();

  it("checks the month, the day for that month, and the year", () => {
    expect(birthdayProblem({ month: 3, day: 6, year: null }, now)).toBeNull();
    expect(birthdayProblem({ month: 2, day: 29, year: null }, now)).toBeNull();
    expect(birthdayProblem({ month: 2, day: 29, year: 1988 }, now)).toBeNull();
    expect(birthdayProblem({ month: 13, day: 1, year: null }, now)).toBe("month");
    expect(birthdayProblem({ month: 0, day: 1, year: null }, now)).toBe("month");
    expect(birthdayProblem({ month: 4, day: 31, year: null }, now)).toBe("day");
    expect(birthdayProblem({ month: 2, day: 30, year: null }, now)).toBe("day");
    expect(birthdayProblem({ month: 2, day: 29, year: 1989 }, now)).toBe("day");
    expect(birthdayProblem({ month: 1, day: 1, year: 1899 }, now)).toBe("year");
    expect(birthdayProblem({ month: 12, day: 28, year: 2026 }, now)).toBe("year");
    expect(birthdayProblem({ month: 12, day: 27, year: 2026 }, now)).toBeNull();
    expect(birthdayProblem({ month: 1.5, day: 1, year: null }, now)).toBe("month");
  });

  it("writes the log value with or without the year", () => {
    expect(birthdayValue({ month: 3, day: 6, year: 1984 })).toBe("1984-03-06");
    expect(birthdayValue({ month: 3, day: 6, year: null })).toBe("--03-06");
  });

  it("finds the next birthday, today included, and the age turned", () => {
    expect(nextBirthday({ month: 12, day: 27, year: 1984 }, "2026-12-27")).toEqual({
      date: "2026-12-27",
      daysAway: 0,
      age: 42,
    });
    expect(nextBirthday({ month: 1, day: 2, year: null }, "2026-12-27")).toEqual({
      date: "2027-01-02",
      daysAway: 6,
      age: null,
    });
    expect(nextBirthday({ month: 12, day: 26, year: 2000 }, "2026-12-27")).toMatchObject({
      date: "2027-12-26",
      age: 27,
    });
  });

  it("puts Feb 29 on Feb 28 outside leap years (R5.3)", () => {
    const leapling = { month: 2, day: 29, year: 1988 };
    expect(nextBirthday(leapling, "2027-01-10")).toMatchObject({ date: "2027-02-28", age: 39 });
    expect(nextBirthday(leapling, "2027-02-28")).toMatchObject({ daysAway: 0 });
    expect(nextBirthday(leapling, "2028-02-28")).toMatchObject({ date: "2028-02-29", daysAway: 1 });
  });
});

/* --- Saving ----------------------------------------------------------------- */

describe("updateProfile with a birthday (R2.5, R5)", () => {
  const counted = async () =>
    (await pg.db.select().from(memberProfileChanges)).filter((c) => c.counted).length;

  it("the first birthday is free; changing or removing it counts", async () => {
    await member("egon@gmail.com", "spengler", "Egon Spengler");
    const day = noon("2026-12-01");
    const first = await updateProfile(
      pg.db,
      "egon@gmail.com",
      { birthday: { month: 3, day: 6, year: null } },
      day,
    );
    expect(first).toMatchObject({
      ok: true,
      profile: { birthMonth: 3, birthDay: 6, birthYear: null },
    });
    expect(await counted()).toBe(0);

    await updateProfile(
      pg.db,
      "egon@gmail.com",
      { birthday: { month: 3, day: 6, year: 1984 } },
      day,
    );
    expect(await counted()).toBe(1);
    await updateProfile(pg.db, "egon@gmail.com", { birthday: null }, day);
    expect(await counted()).toBe(2);

    const [log] = await pg.db
      .select()
      .from(memberProfileChanges)
      .where(eq(memberProfileChanges.newValue, "1984-03-06"));
    expect(log).toMatchObject({ field: "birthday", oldValue: "--03-06" });
  });

  it("shares the limit with the other fields", async () => {
    await member("egon@gmail.com", "spengler", "Egon Spengler");
    // Each save a minute apart: one save is one submission.
    let minute = 0;
    const at = () => new Date(noon("2026-12-01").getTime() + minute++ * 60_000);
    await updateProfile(pg.db, "egon@gmail.com", { displayName: "Egon" }, at());
    await updateProfile(
      pg.db,
      "egon@gmail.com",
      { birthday: { month: 1, day: 1, year: null } },
      at(),
    );
    for (const name of ["Egon S", "Dr Egon", "Egon Sp"]) {
      await updateProfile(pg.db, "egon@gmail.com", { displayName: name }, at());
    }
    const refused = await updateProfile(
      pg.db,
      "egon@gmail.com",
      { birthday: { month: 1, day: 2, year: null } },
      at(),
    );
    expect(refused).toMatchObject({ ok: false, error: "change_limited" });
  });

  it("refuses an invalid birthday and saves nothing", async () => {
    await member("egon@gmail.com", "spengler", "Egon Spengler");
    const result = await updateProfile(pg.db, "egon@gmail.com", {
      displayName: "Egon",
      birthday: { month: 4, day: 31, year: null },
    });
    expect(result).toMatchObject({ ok: false, error: "birthday_invalid", problem: "day" });
    expect(await pg.db.select().from(memberProfileChanges)).toHaveLength(0);
  });

  it("the same birthday again is no change", async () => {
    await member("egon@gmail.com", "spengler", "Egon Spengler");
    const birthday = { month: 3, day: 6, year: 1984 };
    await updateProfile(pg.db, "egon@gmail.com", { birthday });
    expect(await updateProfile(pg.db, "egon@gmail.com", { birthday })).toMatchObject({
      ok: true,
      changed: false,
    });
  });
});

describe("the profile API and birthdays", () => {
  beforeEach(async () => {
    await member("egon@gmail.com", "spengler", "Egon Spengler");
    await member("ray@gmail.com", "stantz", "Ray Stantz");
  });

  it("saves a birthday and shows the year only to its owner (R5.1)", async () => {
    const res = await patch("egon@gmail.com", { birthday: { month: 3, day: 6, year: 1984 } });
    expect(res.status).toBe(200);
    expect((await res.json()).profile.birthday).toEqual({ month: 3, day: 6, year: 1984 });

    const ray = await call(getProfile, request("/api/profile?slug=spengler", "ray@gmail.com"));
    expect((await ray.json()).profile.birthday).toEqual({ month: 3, day: 6, year: null });
  });

  it("a year is optional; null removes the birthday", async () => {
    await patch("egon@gmail.com", { birthday: { month: 3, day: 6 } });
    const res = await patch("egon@gmail.com", { birthday: null });
    expect((await res.json()).profile.birthday).toBeNull();
  });

  it("400 for a malformed or impossible birthday", async () => {
    for (const birthday of [
      "03-06",
      { month: "3", day: 6 },
      { month: 3 },
      { month: 3, day: 6, year: "84" },
    ]) {
      const res = await patch("egon@gmail.com", { birthday });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_request" });
    }
    const res = await patch("egon@gmail.com", { birthday: { month: 2, day: 30 } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "birthday_invalid",
      message: "That day isn't in that month.",
    });
  });
});

/* --- The officers' list (R5.3) ---------------------------------------------- */

describe("the officers' birthday list (R5.3)", () => {
  beforeEach(async () => {
    await member("egon@gmail.com", "spengler", "Egon Spengler");
    await member("ray@gmail.com", "stantz", "Ray Stantz");
    await member("peter@gmail.com", "venkman", "Peter Venkman");
    await member("winston@gmail.com", "zeddemore", "Winston Zeddemore");
    await updateProfile(pg.db, "egon@gmail.com", { birthday: { month: 1, day: 3, year: null } });
    await updateProfile(pg.db, "ray@gmail.com", { birthday: { month: 12, day: 27, year: 1984 } });
    await updateProfile(pg.db, "peter@gmail.com", { birthday: { month: 12, day: 26, year: null } });
  });

  it("lists by upcoming birthday, today's first, without anyone who has none", async () => {
    const res = await call(getBirthdays, request("/api/birthdays", "egon@gmail.com", {}, true));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    expect(body.birthdays).toHaveLength(3);
    const entries = birthdayEntries(
      await listBirthdayProfiles(pg.db),
      noon("2026-12-27").getTime(),
    );
    expect(entries.map((e) => [e.name, e.daysAway, e.age])).toEqual([
      ["Ray Stantz", 0, 42],
      ["Egon Spengler", 7, null],
      ["Peter Venkman", 364, null],
    ]);
    expect(entries[0]).toMatchObject({
      slug: "stantz",
      discordUsername: "stantz",
      month: 12,
      day: 27,
    });
    expect(JSON.stringify(body)).not.toContain("1984");
  });

  it("is for officers only", async () => {
    const res = await call(getBirthdays, request("/api/birthdays", "egon@gmail.com"));
    expect(res.status).toBe(403);
    const csv = await call(getBirthdaysCsv, request("/api/birthdays.csv", "egon@gmail.com"));
    expect(csv.status).toBe(403);
  });

  it("exports CSV in the list's order", async () => {
    const res = await call(
      getBirthdaysCsv,
      request("/api/birthdays.csv", "ray@gmail.com", {}, true),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toMatch(/gbva-birthdays-\d{4}-\d{2}-\d{2}\.csv/);
    const lines = (await res.text()).trim().split("\r\n");
    expect(lines[0]).toBe("Next birthday,Birthday,Name,Discord username,Turns,Profile");
    expect(lines).toHaveLength(4);
  });

  it("writes each row's cells", () => {
    const csv = birthdaysToCsv(
      [
        {
          slug: "stantz",
          name: "=Ray",
          discordUsername: "stantz",
          month: 12,
          day: 27,
          date: "2026-12-27",
          daysAway: 0,
          age: 42,
        },
      ],
      ORIGIN,
    );
    expect(csv.split("\r\n")[1]).toBe(
      `"2026-12-27","December 27","'=Ray","stantz","42","${ORIGIN}/members/u/stantz"`,
    );
  });
});
