/**
 * Checks the Vercel OIDC token before a script talks to Google.
 *
 * Scripts without GOOGLE_SERVICE_ACCOUNT_KEY authenticate through Workload
 * Identity Federation with the VERCEL_OIDC_TOKEN pulled into .env.local, which
 * lasts about 12 hours. Once it expires, @vercel/oidc tries to refresh it from
 * .vercel/project.json, which this repo doesn't have (it's linked through
 * repo.json), and fails with "project.json not found". This explains the real
 * problem instead.
 */

/**
 * Refreshes only the token line, so local-only settings in .env.local survive
 * (`vercel env pull .env.local` would replace the whole file).
 */
export const REFRESH_COMMAND =
  "vercel env pull .vercel/.env.oidc --yes && sed -i '' '/^VERCEL_OIDC_TOKEN=/d' .env.local && " +
  // Without a final newline, the token would be glued onto the last setting.
  `{ [ -z "$(tail -c1 .env.local)" ] || echo >> .env.local; } && ` +
  "grep '^VERCEL_OIDC_TOKEN=' .vercel/.env.oidc >> .env.local && rm .vercel/.env.oidc";

/** Seconds since the epoch when the token expires, or null if it can't be read. */
export function tokenExpiry(token: string): number | null {
  const [, payload] = token.split(".");
  if (!payload) return null;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof exp === "number" ? exp : null;
  } catch {
    return null;
  }
}

/**
 * An error message when the script would fail on an expired or missing token,
 * or null when it's fine (or a service account key is used instead).
 * `minMinutes` is how long the token must still be valid for the run.
 */
export function oidcTokenProblem(minMinutes = 15, nowMs = Date.now()): string | null {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_KEY?.trim()) return null;

  const token = process.env.VERCEL_OIDC_TOKEN?.trim().replace(/^"|"$/g, "");
  const fix = `Refresh it (keeps the rest of .env.local):\n\n  ${REFRESH_COMMAND}\n`;
  if (!token) return `VERCEL_OIDC_TOKEN isn't set in .env.local. ${fix}`;

  const exp = tokenExpiry(token);
  if (exp === null) return `VERCEL_OIDC_TOKEN in .env.local isn't a valid token. ${fix}`;

  const minutesLeft = Math.floor((exp * 1000 - nowMs) / 60_000);
  if (minutesLeft <= 0) {
    const ago = -minutesLeft;
    const when =
      ago < 120
        ? `${ago} minutes`
        : ago < 48 * 60
          ? `${Math.round(ago / 60)} hours`
          : `${Math.round(ago / (24 * 60))} days`;
    return `VERCEL_OIDC_TOKEN in .env.local expired ${when} ago. ${fix}`;
  }
  if (minutesLeft < minMinutes) {
    return `VERCEL_OIDC_TOKEN in .env.local expires in ${minutesLeft} minutes, too soon for this run. ${fix}`;
  }
  return null;
}
