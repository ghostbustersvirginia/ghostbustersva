import { afterEach, describe, expect, it, vi } from "vitest";
import { oidcTokenProblem, tokenExpiry } from "../scripts/lib/oidc-token";

const NOW = 1_800_000_000_000;

function token(exp: number | undefined): string {
  const payload = Buffer.from(JSON.stringify(exp === undefined ? {} : { exp })).toString(
    "base64url",
  );
  return `eyJhbGciOiJSUzI1NiJ9.${payload}.signature`;
}

afterEach(() => vi.unstubAllEnvs());

describe("tokenExpiry", () => {
  it("reads exp from the payload", () => {
    expect(tokenExpiry(token(123))).toBe(123);
  });

  it("returns null for a malformed token or a missing exp", () => {
    expect(tokenExpiry("not-a-jwt")).toBeNull();
    expect(tokenExpiry("a.%%%.c")).toBeNull();
    expect(tokenExpiry(token(undefined))).toBeNull();
  });
});

describe("oidcTokenProblem", () => {
  it("is fine with a service account key, whatever the token", () => {
    vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_KEY", "{}");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
    expect(oidcTokenProblem(15, NOW)).toBeNull();
  });

  it("is fine with a token valid long enough", () => {
    vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", token(NOW / 1000 + 3600));
    expect(oidcTokenProblem(30, NOW)).toBeNull();
  });

  it("accepts a token wrapped in quotes, as vercel env pull writes it", () => {
    vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", `"${token(NOW / 1000 + 3600)}"`);
    expect(oidcTokenProblem(30, NOW)).toBeNull();
  });

  it("explains a missing token", () => {
    vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "");
    expect(oidcTokenProblem(15, NOW)).toMatch(/isn't set.*vercel env pull/s);
  });

  it("says how long ago the token expired", () => {
    vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", token(NOW / 1000 - 45 * 60));
    expect(oidcTokenProblem(15, NOW)).toMatch(/expired 45 minutes ago/);
    vi.stubEnv("VERCEL_OIDC_TOKEN", token(NOW / 1000 - 17 * 24 * 3600));
    expect(oidcTokenProblem(15, NOW)).toMatch(/expired 17 days ago/);
    vi.stubEnv("VERCEL_OIDC_TOKEN", token(NOW / 1000 - 5 * 3600));
    expect(oidcTokenProblem(15, NOW)).toMatch(/expired 5 hours ago/);
  });

  it("refuses a token that expires during the run", () => {
    vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", token(NOW / 1000 + 10 * 60));
    expect(oidcTokenProblem(30, NOW)).toMatch(/expires in 10 minutes/);
  });

  it("names the refresh command that keeps .env.local", () => {
    vi.stubEnv("GOOGLE_SERVICE_ACCOUNT_KEY", "");
    vi.stubEnv("VERCEL_OIDC_TOKEN", "garbage");
    expect(oidcTokenProblem(15, NOW)).toContain("vercel env pull .vercel/.env.oidc");
  });
});
