/**
 * PRD 018, R1: who can edit events. The editors group is checked with the
 * other groups at sign-in and re-check, and live on every save.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const groups = vi.hoisted(() => ({
  members: new Map<string, Set<string>>(),
  failing: new Set<string>(),
  calls: [] as string[],
}));
const env = vi.hoisted(() => ({ editors: "officers@ghostbustersva.com" }));

vi.mock("../src/lib/member-calendar/server/google-api", () => ({
  isGroupMember: async (group: string, email: string) => {
    groups.calls.push(group);
    if (groups.failing.has(group)) throw new Error(`lookup failed: ${group}`);
    return groups.members.get(group)?.has(email) ?? false;
  },
}));

vi.mock("../src/lib/member-calendar/server/env", () => ({
  memberEnv: {
    membersGroup: () => "all-members@ghostbustersva.com",
    organizersGroup: () => "officers@ghostbustersva.com",
    eventEditorsGroup: () => env.editors,
    sessionSecret: () => "test-secret",
    membershipTtlMinutes: () => 720,
    siteOrigin: () => "https://ghostbustersva.com",
    // Discord linking off: the Discord-required gate (PRD 024, R1) doesn't apply.
    discordEnabled: () => false,
  },
}));

import { checkMembership, requireEventEditor } from "../src/lib/member-calendar/server/http";
import {
  decodeSession,
  encodeSession,
  newSession,
  SESSION_COOKIE,
} from "../src/lib/member-calendar/server/session";

const SECRET = "test-secret";

function setGroup(group: string, ...emails: string[]) {
  groups.members.set(group, new Set(emails));
}

function requestWith(session: Parameters<typeof newSession>[0], checkedAt = Date.now()) {
  const cookie = encodeSession({ ...newSession(session), checkedAt }, SECRET);
  return new Request("https://ghostbustersva.com/api/calendar/event-edit", {
    method: "POST",
    headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
  });
}

function cookieFrom(setCookie: string | null) {
  const value = setCookie?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1];
  return decodeSession(value, SECRET);
}

beforeEach(() => {
  groups.members.clear();
  groups.failing.clear();
  groups.calls.length = 0;
  env.editors = "officers@ghostbustersva.com";
  setGroup("all-members@ghostbustersva.com", "member@gmail.com", "editor@gmail.com");
  setGroup("officers@ghostbustersva.com", "officer@gmail.com");
  setGroup("event-editors@ghostbustersva.com", "editor@gmail.com");
});

describe("checkMembership: canEditEvents", () => {
  it("defaults to the organizers group, with one lookup for both flags", async () => {
    expect(await checkMembership("officer@gmail.com")).toEqual({
      isMember: true,
      isOrganizer: true,
      canEditEvents: true,
    });
    expect(groups.calls.filter((g) => g === "officers@ghostbustersva.com")).toHaveLength(1);
    expect(await checkMembership("member@gmail.com")).toMatchObject({ canEditEvents: false });
  });

  it("uses GBVA_EVENT_EDITORS_GROUP when it's set, without making editors officers", async () => {
    env.editors = "event-editors@ghostbustersva.com";
    expect(await checkMembership("editor@gmail.com")).toEqual({
      isMember: true,
      isOrganizer: false,
      canEditEvents: true,
    });
    expect(await checkMembership("officer@gmail.com")).toMatchObject({
      isOrganizer: true,
      canEditEvents: false,
    });
  });

  it("treats a failed editors lookup as not an editor, without blocking sign-in", async () => {
    env.editors = "event-editors@ghostbustersva.com";
    groups.failing.add("event-editors@ghostbustersva.com");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await checkMembership("editor@gmail.com")).toEqual({
      isMember: true,
      isOrganizer: false,
      canEditEvents: false,
    });
  });
});

describe("requireEventEditor", () => {
  it("allows an editor, checking the group live", async () => {
    const check = await requireEventEditor(
      requestWith({
        email: "officer@gmail.com",
        name: "O",
        isOrganizer: true,
        canEditEvents: true,
      }),
    );
    expect(check.ok).toBe(true);
    expect(check.ok && check.setCookie).toBeNull();
    expect(groups.calls).toEqual(["officers@ghostbustersva.com"]);
  });

  it("refuses someone removed from the group, even with an editor cookie, and updates it", async () => {
    const check = await requireEventEditor(
      requestWith({
        email: "member@gmail.com",
        name: "M",
        isOrganizer: false,
        canEditEvents: true,
      }),
    );
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.response.status).toBe(403);
    const cookie = cookieFrom(check.response.headers.get("Set-Cookie"));
    expect(cookie).toMatchObject({ email: "member@gmail.com", canEditEvents: false });
  });

  it("refuses a member who isn't an editor", async () => {
    const check = await requireEventEditor(
      requestWith({
        email: "member@gmail.com",
        name: "M",
        isOrganizer: false,
        canEditEvents: false,
      }),
    );
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.response.status).toBe(403);
    expect(check.response.headers.get("Set-Cookie")).toBeNull();
  });

  it("allows someone just added to the group, and updates their cookie", async () => {
    env.editors = "event-editors@ghostbustersva.com";
    const check = await requireEventEditor(
      requestWith({
        email: "editor@gmail.com",
        name: "E",
        isOrganizer: false,
        canEditEvents: false,
      }),
    );
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(check.session.canEditEvents).toBe(true);
    expect(cookieFrom(check.setCookie)).toMatchObject({ canEditEvents: true });
  });

  it("refuses without a session", async () => {
    const check = await requireEventEditor(new Request("https://ghostbustersva.com/x"));
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.response.status).toBe(401);
    expect(groups.calls).toEqual([]);
  });

  it("lets a failed live lookup throw, so the route refuses the save", async () => {
    groups.failing.add("officers@ghostbustersva.com");
    await expect(
      requireEventEditor(
        requestWith({
          email: "officer@gmail.com",
          name: "O",
          isOrganizer: true,
          canEditEvents: true,
        }),
      ),
    ).rejects.toThrow("lookup failed");
  });

  it("re-checks a legacy cookie's groups, so an officer gets the editor flag", async () => {
    const payload = Buffer.from(
      JSON.stringify({ e: "officer@gmail.com", n: "O", o: 1, c: Date.now(), x: Date.now() + 1e9 }),
    ).toString("base64url");
    const { createHmac } = await import("node:crypto");
    const signature = createHmac("sha256", SECRET).update(payload).digest("base64url");
    const check = await requireEventEditor(
      new Request("https://ghostbustersva.com/x", {
        headers: { cookie: `${SESSION_COOKIE}=${payload}.${signature}` },
      }),
    );
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(cookieFrom(check.setCookie)).toMatchObject({ canEditEvents: true });
    // Membership re-check (members + officers), then the live editor check.
    expect(groups.calls).toContain("all-members@ghostbustersva.com");
  });
});
