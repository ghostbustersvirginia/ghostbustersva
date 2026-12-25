/**
 * Google Photos OAuth for scripts (PRD 021). The Photos Library API acts for a
 * signed-in user, not a service account, so calendar-automation@ authorizes the
 * app once and we keep its refresh token.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const PHOTOS_APPEND_SCOPE = "https://www.googleapis.com/auth/photoslibrary.appendonly";
export const PHOTOS_API = "https://photoslibrary.googleapis.com/v1";

export interface PhotosClient {
  clientId: string;
  clientSecret: string;
}

export function photosClientFromEnv(): PhotosClient | null {
  const clientId = process.env.GOOGLE_PHOTOS_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_PHOTOS_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/**
 * Google's installed-app flow on a loopback port, with PKCE. Opens the browser
 * and resolves with the refresh token once the user consents.
 */
export async function authorizeOnLoopback(
  client: PhotosClient,
  loginHint: string,
): Promise<string> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("hex");

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>(
    (resolve, reject) => {
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/") {
          res.writeHead(404).end();
          return;
        }
        const error = url.searchParams.get("error");
        const got = url.searchParams.get("code");
        const ok = !error && got && url.searchParams.get("state") === state;
        res
          .writeHead(ok ? 200 : 400, { "Content-Type": "text/plain; charset=utf-8" })
          .end(ok ? "Authorized. You can close this tab." : `Authorization failed: ${error}`);
        server.close();
        if (ok) resolve({ code: got, redirectUri });
        else reject(new Error(`Authorization failed: ${error ?? "bad state or no code"}`));
      });
      let redirectUri = "";
      server.listen(0, "127.0.0.1", () => {
        redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        auth.search = new URLSearchParams({
          client_id: client.clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: PHOTOS_APPEND_SCOPE,
          access_type: "offline",
          prompt: "consent",
          login_hint: loginHint,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state,
        }).toString();
        console.log(
          `\nSign in as ${loginHint} in the browser. If it doesn't open, visit:\n\n${auth}\n`,
        );
        spawn("open", [auth.toString()], { stdio: "ignore" }).on("error", () => {});
      });
    },
  );

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }),
  });
  const body = (await res.json()) as { refresh_token?: string; error_description?: string };
  if (!res.ok || !body.refresh_token) {
    throw new Error(
      `Token exchange failed (${res.status}): ${body.error_description ?? "no refresh token"}`,
    );
  }
  return body.refresh_token;
}

/** An access token from the stored refresh token. */
export async function photosAccessToken(
  client: PhotosClient,
  refreshToken: string,
): Promise<{ token: string; scope: string; expiresIn: number }> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const body = (await res.json()) as {
    access_token?: string;
    scope?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !body.access_token) {
    throw new Error(
      `Refreshing the Photos token failed (${res.status}): ${body.error_description ?? body.error ?? "no access token"}`,
    );
  }
  return { token: body.access_token, scope: body.scope ?? "", expiresIn: body.expires_in ?? 0 };
}

/** Creates an album owned by the app, which is the only kind it may add photos to. */
export async function createAlbum(accessToken: string, title: string): Promise<string> {
  const res = await fetch(`${PHOTOS_API}/albums`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ album: { title } }),
  });
  const body = (await res.json()) as { id?: string; error?: { message?: string } };
  if (!res.ok || !body.id) {
    throw new Error(`Creating the album failed (${res.status}): ${body.error?.message ?? "no id"}`);
  }
  return body.id;
}
