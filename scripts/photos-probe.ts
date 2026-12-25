/**
 * PRD 021, phase 0: checks that members' browsers can upload photos straight to
 * Google Photos, before the upload page is built.
 *
 * Run:  npm run probe:photos
 *
 * Config (in .env.local):
 *   GOOGLE_PHOTOS_CLIENT_ID, GOOGLE_PHOTOS_CLIENT_SECRET   the Photos OAuth client
 *   GOOGLE_PHOTOS_REFRESH_TOKEN   from `npm run setup:photos`
 *   PHOTOS_PROBE_ALBUM_ID         optional; otherwise the probe creates a
 *                                 "delete me" album (the API can't delete albums)
 *   PHOTOS_PROBE_IMAGE            optional JPEG (default: a site photo)
 *
 * Service-account checks use the site's usual Google credentials (key or Vercel
 * OIDC). Photos the probe uploads stay in calendar-automation@'s library: the
 * API can't delete them, so delete them in Google Photos afterwards.
 *
 * Results are printed as a Markdown table for PRD 021's "Probe results".
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { memberEnv } from "../src/lib/member-calendar/server/env";
import { serviceAccountToken } from "../src/lib/member-calendar/server/google-auth";
import { oidcTokenProblem } from "./lib/oidc-token";
import {
  createAlbum,
  PHOTOS_API,
  PHOTOS_APPEND_SCOPE,
  photosAccessToken,
  photosClientFromEnv,
} from "./lib/photos-oauth";

function fail(message: string): never {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

const client = photosClientFromEnv();
const refreshToken = process.env.GOOGLE_PHOTOS_REFRESH_TOKEN?.trim();
if (!client) fail("Set GOOGLE_PHOTOS_CLIENT_ID and GOOGLE_PHOTOS_CLIENT_SECRET in .env.local.");
if (!refreshToken) fail("Set GOOGLE_PHOTOS_REFRESH_TOKEN (run `npm run setup:photos` first).");

const imagePath =
  process.env.PHOTOS_PROBE_IMAGE?.trim() || "src/content/images/ghostbusters-car.jpg";
const jpeg = (() => {
  try {
    return readFileSync(imagePath);
  } catch {
    return fail(`Can't read the test image at ${imagePath}.`);
  }
})();
if (!jpeg.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
  fail(`${imagePath} isn't a JPEG.`);

const ORIGINS = [
  "http://localhost:4321",
  (process.env.SITE_URL || "https://gbva-site.vercel.app").replace(/\/+$/, ""),
];
const UPLOAD_HEADERS =
  "authorization,content-type,x-goog-upload-content-type,x-goog-upload-protocol";

const results: { check: string; question: string; result: string }[] = [];

function check(id: string, question: string, ok: boolean | null, detail = "") {
  const mark = ok === null ? "–" : ok ? "✔" : "✖";
  console.log(`  ${mark} ${id}: ${question}${detail ? ` (${detail})` : ""}`);
  const fallback = ok === null ? "skipped" : ok ? "yes" : "no";
  results.push({ check: id, question, result: `${mark} ${detail || fallback}` });
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as { error?: { message?: string; status?: string } | string };
    if (typeof body.error === "string") return `${res.status} ${body.error}`;
    return `${res.status} ${body.error?.status ?? ""} ${body.error?.message ?? ""}`.trim();
  } catch {
    return `${res.status} ${text.slice(0, 160)}`.trim();
  }
}

interface Upload {
  ok: boolean;
  status: number;
  uploadToken?: string;
  allowOrigin: string | null;
  error?: string;
}

/** POST /v1/uploads as a browser on `origin` would. */
async function upload(
  token: string,
  bytes: Buffer,
  mimeType: string,
  origin = ORIGINS[0],
): Promise<Upload> {
  const res = await fetch(`${PHOTOS_API}/uploads`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/octet-stream",
      "X-Goog-Upload-Content-Type": mimeType,
      "X-Goog-Upload-Protocol": "raw",
      Origin: origin,
    },
    body: new Uint8Array(bytes),
  });
  const allowOrigin = res.headers.get("access-control-allow-origin");
  if (!res.ok) return { ok: false, status: res.status, allowOrigin, error: await errorText(res) };
  return { ok: true, status: res.status, allowOrigin, uploadToken: (await res.text()).trim() };
}

interface Created {
  ok: boolean;
  detail: string;
  description?: string;
  productUrl?: string;
}

async function batchCreate(
  token: string,
  albumId: string | undefined,
  uploadToken: string,
  fileName: string,
  description: string,
): Promise<Created> {
  const res = await fetch(`${PHOTOS_API}/mediaItems:batchCreate`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      albumId,
      newMediaItems: [{ description, simpleMediaItem: { uploadToken, fileName } }],
    }),
  });
  if (!res.ok) return { ok: false, detail: await errorText(res) };
  const body = (await res.json()) as {
    newMediaItemResults?: {
      status?: { code?: number; message?: string };
      mediaItem?: { description?: string; productUrl?: string };
    }[];
  };
  const item = body.newMediaItemResults?.[0];
  const ok = !item?.status?.code && Boolean(item?.mediaItem);
  return {
    ok,
    detail: ok ? "created" : `${item?.status?.code ?? "?"} ${item?.status?.message ?? "no result"}`,
    description: item?.mediaItem?.description,
    productUrl: item?.mediaItem?.productUrl,
  };
}

async function preflight(origin: string) {
  const res = await fetch(`${PHOTOS_API}/uploads`, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": UPLOAD_HEADERS,
    },
  });
  const allowOrigin = res.headers.get("access-control-allow-origin");
  const methods = (res.headers.get("access-control-allow-methods") ?? "").toUpperCase();
  const headers = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
  const allHeaders = UPLOAD_HEADERS.split(",").every((h) => headers.includes(h));
  const ok =
    res.ok &&
    (allowOrigin === origin || allowOrigin === "*") &&
    methods.includes("POST") &&
    allHeaders;
  check(
    "P2",
    `Preflight from ${origin} allowed?`,
    ok,
    `${res.status}, allow-origin ${allowOrigin ?? "none"}`,
  );
}

/** The test JPEG converted to HEIC with macOS sips, or null where sips isn't available. */
function heic(): Buffer | null {
  const src = join(tmpdir(), `photos-probe-${Date.now()}.jpg`);
  const out = src.replace(/\.jpg$/, ".heic");
  try {
    writeFileSync(src, jpeg);
    execFileSync("sips", ["-s", "format", "heic", src, "--out", out], { stdio: "ignore" });
    return readFileSync(out);
  } catch {
    return null;
  }
}

/** A ~20 MB JPEG: the test photo with padding after its end marker, which decoders ignore. */
function largeJpeg(): Buffer {
  const size = 20 * 1024 * 1024;
  return Buffer.concat([jpeg, Buffer.alloc(Math.max(0, size - jpeg.length), 0)]);
}

async function serviceAccountCheck(id: string, question: string, subject?: string) {
  const problem = oidcTokenProblem(5);
  if (problem) {
    check(id, question, null, `skipped: ${problem.split(".")[0]}`);
    return;
  }
  let token: string;
  try {
    token = await serviceAccountToken([PHOTOS_APPEND_SCOPE], subject);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(id, question, true, `refused at token: ${message.slice(0, 120)}`);
    return;
  }
  // Google takes the bytes from any valid token; creating the photo is the real test.
  const result = await upload(token, jpeg, "image/jpeg");
  if (!result.uploadToken) {
    check(id, question, true, `refused at upload: ${result.error}`);
    return;
  }
  const created = await batchCreate(token, undefined, result.uploadToken, "sa-probe.jpg", "Probe");
  check(
    id,
    question,
    !created.ok,
    created.ok
      ? "PHOTO CREATED, a service account can upload"
      : `bytes accepted, batchCreate refused: ${created.detail}`,
  );
}

async function run() {
  const account = memberEnv.delegatedUser();
  const date = new Date().toISOString().slice(0, 10);
  console.log(`\nPRD 021 phase 0 probe, as ${account}\n`);

  // P1: the refresh token mints an upload-only token.
  const { token, scope, expiresIn } = await photosAccessToken(client!, refreshToken!);
  const scopes = scope.split(" ").filter(Boolean);
  check(
    "P1",
    "Refresh token gives an appendonly-only token?",
    scopes.length === 1 && scopes[0] === PHOTOS_APPEND_SCOPE,
    `scopes: ${scopes.map((s) => s.split("/").pop()).join(", ")}; lasts ${Math.round(expiresIn / 60)} min`,
  );

  let albumId = process.env.PHOTOS_PROBE_ALBUM_ID?.trim();
  if (!albumId) {
    albumId = await createAlbum(token, `GBVA photo upload probe ${date} (delete me)`);
    console.log(`  Created a probe album; set PHOTOS_PROBE_ALBUM_ID=${albumId} to reuse it.`);
  }

  // P2 and P3: what a browser needs, preflight then a readable response.
  for (const origin of ORIGINS) await preflight(origin);
  const first = await upload(token, jpeg, "image/jpeg");
  check(
    "P3",
    "Upload with an Origin header returns a token and allow-origin?",
    first.ok && first.allowOrigin === ORIGINS[0],
    first.ok
      ? `${first.status}, allow-origin ${first.allowOrigin ?? "none"}`
      : `${first.error}, allow-origin ${first.allowOrigin ?? "none"}`,
  );

  // P4: the server adds it to the album with a description.
  const description = `Probe — ${date}\nUploaded by the PRD 021 probe\nNote: café ✓ (non-ASCII check)`;
  let productUrl: string | undefined;
  if (first.uploadToken) {
    const created = await batchCreate(token, albumId, first.uploadToken, "probe.jpg", description);
    productUrl = created.productUrl;
    check(
      "P4",
      "batchCreate adds it to the album with the description?",
      created.ok && created.description === description,
      created.ok && created.description !== description
        ? "created, description differs"
        : created.detail,
    );
  } else {
    check("P4", "batchCreate adds it to the album with the description?", null, "no upload token");
  }

  // P5 and P6: formats and sizes members will send.
  const heicBytes = heic();
  if (heicBytes) {
    const up = await upload(token, heicBytes, "image/heic");
    const created = up.uploadToken
      ? await batchCreate(token, albumId, up.uploadToken, "probe.heic", "Probe HEIC")
      : { ok: false, detail: up.error ?? "upload failed" };
    check(
      "P5",
      "HEIC accepted?",
      created.ok,
      `${Math.round(heicBytes.length / 1024)} KB, ${created.detail}`,
    );
  } else {
    check("P5", "HEIC accepted?", null, "sips couldn't make a HEIC");
  }
  const big = largeJpeg();
  const started = Date.now();
  const upBig = await upload(token, big, "image/jpeg");
  const createdBig = upBig.uploadToken
    ? await batchCreate(token, albumId, upBig.uploadToken, "probe-20mb.jpg", "Probe 20 MB")
    : { ok: false, detail: upBig.error ?? "upload failed" };
  check(
    "P6",
    "20 MB JPEG accepted in one raw upload?",
    createdBig.ok,
    `${createdBig.detail}, ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );

  // P7 and P8: can we skip the refresh token?
  await serviceAccountCheck("P7", "Service account (as itself) refused?");
  await serviceAccountCheck(
    "P8",
    "Service account (delegated as calendar-automation@) refused?",
    account,
  );

  if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    console.log(`\n  Check P9: open Google Photos as ${account} and find the probe album.`);
    if (productUrl) console.log(`  First photo: ${productUrl}`);
    const notes = await rl.question("  Are the photos there, with the description shown? › ");
    rl.close();
    results.push({
      check: "P9",
      question: "Photos and description visible in Google Photos?",
      result: notes.trim() || "—",
    });
  }

  const lines = [
    `### Probe results (${date})`,
    "",
    "| Check | Question | Result |",
    "| --- | --- | --- |",
    ...results.map(
      (r) =>
        `| ${r.check} | ${r.question} | ${r.result.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`,
    ),
  ];
  const file = join(tmpdir(), `prd-021-phase0-${Date.now()}.md`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  console.log(`\n${lines.join("\n")}\n\nSaved to ${file}`);
  console.log("\nDelete the probe photos and album in Google Photos when you're done.\n");
}

run().catch((error) => fail(error instanceof Error ? error.message : String(error)));
