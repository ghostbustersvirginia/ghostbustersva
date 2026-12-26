/**
 * PRD 023, phase 0: checks how Google Calendar and Vercel Blob behave for
 * public event copies, before the sync is built. It writes only to the new
 * public calendar, never to GBVA Events, and deletes everything it creates.
 *
 * Run:  npm run probe:public-events
 *       npm run probe:public-events -- --keep      leave the test events and
 *                                                  image, to look at them
 *       npm run probe:public-events -- --cleanup   delete what --keep left
 *
 * Without a terminal to answer in (or with --keep), checks that need eyes are
 * printed and recorded as "answered in chat" instead of waiting.
 *
 * Config (in .env.local or the environment):
 *   GBVA_PUBLIC_EVENTS_CALENDAR_ID   the public calendar (PRD 023, R1). Its name
 *                                    must contain "public", and it must hold no
 *                                    events but this probe's.
 *   PUBLIC_BLOB_STORE_ID             the public Blob store (R7.1), reached with
 *                                    VERCEL_OIDC_TOKEN. Optional:
 *                                    without it, the image checks are skipped.
 *
 * Automated checks print ✔ or ✖. Checks that need eyes on Google Calendar
 * pause and ask what you saw. Results are printed as a Markdown table for
 * PRD 023's "Probe results".
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { del, list, put } from "@vercel/blob";
import { memberEnv, readEnv } from "../src/lib/member-calendar/server/env";
import { getGoogleAccessToken, SCOPES } from "../src/lib/member-calendar/server/google-auth";
import { oidcTokenProblem } from "./lib/oidc-token";

interface EventDateTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}

interface Attachment {
  fileUrl: string;
  title?: string;
  mimeType?: string;
  fileId?: string;
}

interface Event {
  id: string;
  status?: string;
  summary?: string;
  start?: EventDateTime;
  end?: EventDateTime;
  attachments?: Attachment[];
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
}

const CALENDAR_API = "https://www.googleapis.com/calendar/v3";
const TITLE_PREFIX = "[PRD 023 test]";
const TIME_ZONE = "America/New_York";
const IMAGE = "public/images/ghostbusters-car.jpg";

/* --- Config and safety checks ------------------------------------------- */

function fail(message: string): never {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

const tokenProblem = oidcTokenProblem(20);
if (tokenProblem) fail(tokenProblem);

const calendarId = readEnv("GBVA_PUBLIC_EVENTS_CALENDAR_ID")?.trim();
if (!calendarId) fail("Set GBVA_PUBLIC_EVENTS_CALENDAR_ID in .env.local (PRD 023, R1).");
if (calendarId === memberEnv.calendarId()) {
  fail("GBVA_PUBLIC_EVENTS_CALENDAR_ID is the GBVA Events calendar. Use the new public one.");
}
// The public store, by ID: BLOB_STORE_ID is PRD 009's private store. OIDC authenticates.
const blobStoreId = readEnv("PUBLIC_BLOB_STORE_ID")?.trim();
const blobAuth = { storeId: blobStoreId };

/* --- Google ------------------------------------------------------------- */

interface Raw {
  status: number;
  text: string;
}

async function rawFetch(url: string, init: RequestInit = {}): Promise<Raw> {
  const token = await getGoogleAccessToken([SCOPES.calendar]);
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
    },
  });
  return { status: res.status, text: await res.text() };
}

async function calendar<T>(url: string, init: RequestInit = {}): Promise<T> {
  const { status, text } = await rawFetch(url, init);
  if (status >= 400) {
    // Thrown, not fail(), so run() still cleans up what it created.
    throw new Error(
      `${init.method ?? "GET"} ${url.split("?")[0]} → ${status}: ${text.slice(0, 300)}`,
    );
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

const events = (path = "") =>
  `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId!)}/events${path}`;

/** A Google event ID: base32hex (a–v, 0–9) of a hash, as R5.2 plans. */
function copyId(seed: string): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuv";
  const bytes = createHash("sha256").update(seed).digest();
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.slice(0, 40);
}

function body(title: string, extra: Partial<Event> = {}) {
  const start = new Date(Date.now() + 7 * 24 * 3600_000);
  start.setUTCMinutes(0, 0, 0);
  const end = new Date(start.getTime() + 3600_000);
  return JSON.stringify({
    summary: `${TITLE_PREFIX} ${title}`,
    start: { dateTime: start.toISOString(), timeZone: TIME_ZONE },
    end: { dateTime: end.toISOString(), timeZone: TIME_ZONE },
    ...extra,
  });
}

/* --- Results ------------------------------------------------------------ */

const rl = createInterface({ input: process.stdin, output: process.stdout });
const results: { check: string; question: string; result: string }[] = [];
const createdEvents = new Set<string>();
const createdBlobs: string[] = [];

function check(id: string, question: string, ok: boolean, detail = "") {
  const mark = ok ? "✔" : "✖";
  console.log(`  ${mark} ${id}: ${question}${detail ? ` (${detail})` : ""}`);
  results.push({ check: id, question, result: `${mark} ${detail || (ok ? "yes" : "no")}` });
}

const keep = process.argv.includes("--keep");
const cleanupOnly = process.argv.includes("--cleanup");
const interactive = Boolean(process.stdin.isTTY) && !keep;

async function observe(id: string, question: string) {
  console.log(`\n  Check ${id}: ${question}`);
  if (!interactive) {
    console.log("  → Look, then answer in chat.");
    results.push({ check: id, question, result: "answered in chat" });
    return;
  }
  const notes = await rl.question("  What did you see? (Enter to skip) › ");
  results.push({ check: id, question, result: notes.trim() || "—" });
}

/* --- Checks ------------------------------------------------------------- */

async function assertPublicCalendar(): Promise<string> {
  const list = await calendar<{ summary?: string; items?: Event[] }>(
    `${events()}?maxResults=50&showDeleted=false`,
  );
  const name = list.summary ?? "";
  if (!/public/i.test(name)) {
    fail(
      `The calendar's name is "${name}". It must contain "public", so GBVA Events can't be hit.`,
    );
  }
  const others = (list.items ?? []).filter((e) => !e.summary?.startsWith(TITLE_PREFIX));
  if (others.length > 0) {
    fail(
      `"${name}" already has ${others.length} other event(s). Run this before any copies exist.`,
    );
  }
  return name;
}

/** Check 1: the colour palette, by eye (colors.get needs a scope the site doesn't have). */
async function colours() {
  console.log("\nColour (PRD 023, R6)");
  await observe(
    "1",
    "In Google Calendar, open any event's colour menu. Is Pistachio listed? If not, is Sage?",
  );
}

/** Check 2: insert, patch and delete on the public calendar with the current scope. */
async function writeAccess() {
  console.log("\nWrite access (R1)");
  const id = copyId(`write-${Date.now()}`);
  const insert = await rawFetch(events(), { method: "POST", body: body("write", { id }) });
  check(
    "2a",
    "Can calendar-automation@ insert with a client-chosen ID?",
    insert.status === 200,
    `status ${insert.status}`,
  );
  if (insert.status !== 200) return;
  createdEvents.add(id);
  const patch = await rawFetch(events(`/${id}`), {
    method: "PATCH",
    body: JSON.stringify({ summary: `${TITLE_PREFIX} write (patched)` }),
  });
  check("2b", "Can it patch the event?", patch.status === 200, `status ${patch.status}`);
  const remove = await rawFetch(events(`/${id}`), { method: "DELETE" });
  check("2c", "Can it delete the event?", remove.status === 204, `status ${remove.status}`);
  if (remove.status === 204) createdEvents.delete(id);
}

/** Check 3: what reusing a deleted copy's ID does (unmark, then mark again). */
async function reuseDeletedId() {
  console.log("\nReusing a deleted ID (R5.2)");
  const id = copyId(`reuse-${Date.now()}`);
  await calendar(events(), { method: "POST", body: body("reuse", { id }) });
  createdEvents.add(id);
  await calendar(events(`/${id}`), { method: "DELETE" });
  createdEvents.delete(id);

  const reinsert = await rawFetch(events(), { method: "POST", body: body("reuse again", { id }) });
  check(
    "3a",
    "Does inserting a deleted event's ID again succeed?",
    reinsert.status === 200,
    `status ${reinsert.status}`,
  );
  if (reinsert.status === 200) {
    createdEvents.add(id);
    return;
  }
  const deleted = await rawFetch(events(`/${id}`));
  const status = deleted.status === 200 ? (JSON.parse(deleted.text) as Event).status : "—";
  check(
    "3b",
    "Can the deleted event still be read?",
    deleted.status === 200,
    `status ${deleted.status}, event status ${status}`,
  );
  const restore = await rawFetch(events(`/${id}`), {
    method: "PUT",
    body: body("restored", { status: "confirmed" }),
  });
  check(
    "3c",
    "Does a PUT with status confirmed bring it back?",
    restore.status === 200,
    `status ${restore.status}`,
  );
  if (restore.status === 200) createdEvents.add(id);
}

/** Check 4: a public Blob image on an event, as an attachment and a shared property. */
async function blobImage() {
  console.log("\nImages (R7)");
  if (!blobStoreId) {
    results.push({
      check: "4",
      question: "Public Blob image on an event",
      result: "skipped: no PUBLIC_BLOB_STORE_ID",
    });
    console.log("  – skipped: PUBLIC_BLOB_STORE_ID isn't set");
    return;
  }
  const blob = await put(`public-events/probe-${Date.now()}.jpg`, readFileSync(IMAGE), {
    access: "public",
    contentType: "image/jpeg",
    ...blobAuth,
  });
  createdBlobs.push(blob.url);
  const anonymous = await fetch(blob.url);
  check(
    "4a",
    "Can anyone fetch the uploaded image, with no credentials?",
    anonymous.ok && (anonymous.headers.get("content-type") ?? "").startsWith("image/"),
    `status ${anonymous.status}, ${anonymous.headers.get("content-type")}`,
  );

  const id = copyId(`image-${Date.now()}`);
  const insert = await rawFetch(`${events()}?supportsAttachments=true`, {
    method: "POST",
    body: body("image", {
      id,
      attachments: [{ fileUrl: blob.url, title: "Event image", mimeType: "image/jpeg" }],
      extendedProperties: { shared: { gbvaImageUrl: blob.url } },
    }),
  });
  check(
    "4b",
    "Does Google accept an event with a Blob URL attachment?",
    insert.status === 200,
    `status ${insert.status}${insert.status === 200 ? "" : `: ${insert.text.slice(0, 160)}`}`,
  );
  if (insert.status !== 200) {
    // Without the attachment, so the shared property can still be checked.
    const plain = await rawFetch(events(), {
      method: "POST",
      body: body("image (property only)", {
        id,
        extendedProperties: { shared: { gbvaImageUrl: blob.url } },
      }),
    });
    if (plain.status !== 200) return;
  }
  createdEvents.add(id);
  const saved = await calendar<Event>(`${events(`/${id}`)}?supportsAttachments=true`);
  const attachment = saved.attachments?.[0];
  check(
    "4c",
    "Is the attachment kept as sent?",
    attachment?.fileUrl === blob.url,
    attachment
      ? `fileUrl ${attachment.fileUrl === blob.url ? "unchanged" : "changed"}, fileId ${attachment.fileId ?? "none"}`
      : "no attachment",
  );
  check(
    "4d",
    "Is the shared extended property kept?",
    saved.extendedProperties?.shared?.gbvaImageUrl === blob.url,
  );
  await observe(
    "4e",
    `Open "${TITLE_PREFIX} image" on the public calendar, next week. Does the attachment show, and does clicking it open the image?`,
  );
}

async function cleanup() {
  const statuses = await Promise.all(
    [...createdEvents].map(
      async (id) => (await rawFetch(events(`/${id}`), { method: "DELETE" })).status,
    ),
  );
  if (blobStoreId && createdBlobs.length > 0) await del(createdBlobs, blobAuth);
  console.log(
    `\n→ Deleted ${statuses.length} test event(s)${statuses.every((s) => s === 204 || s === 410) ? "" : ` (statuses ${statuses.join(", ")})`} and ${createdBlobs.length} test image(s).`,
  );
}

/** --cleanup: every probe event on the public calendar, and every probe image. */
async function cleanupLeftovers() {
  const listed = await calendar<{ items?: Event[] }>(`${events()}?maxResults=250`);
  const probeEvents = (listed.items ?? []).filter((e) => e.summary?.startsWith(TITLE_PREFIX));
  for (const event of probeEvents) createdEvents.add(event.id);
  if (blobStoreId) {
    const { blobs } = await list({ prefix: "public-events/probe-", ...blobAuth });
    createdBlobs.push(...blobs.map((b) => b.url));
  }
  await cleanup();
}

async function run() {
  if (cleanupOnly) return cleanupLeftovers();
  const name = await assertPublicCalendar();
  console.log(`\nPublic calendar: "${name}"`);
  console.log(`Acting as: ${memberEnv.delegatedUser()}`);
  console.log(`Public Blob store: ${blobStoreId ? "set" : "not set (image checks skipped)"}`);

  try {
    await colours();
    await writeAccess();
    await reuseDeletedId();
    await blobImage();
  } finally {
    if (keep) {
      console.log(
        `\n→ Kept ${createdEvents.size} test event(s) and ${createdBlobs.length} test image(s). Run with --cleanup when done.`,
      );
    } else {
      await cleanup();
    }
  }

  const lines = [
    `# PRD 023 phase 0 results (${new Date().toISOString().slice(0, 10)})`,
    "",
    `Public calendar: ${name}.`,
    "",
    "| Check | Question | Result |",
    "| --- | --- | --- |",
    ...results.map((r) => `| ${r.check} | ${r.question} | ${r.result.replace(/\|/g, "\\|")} |`),
  ];
  const file = join(tmpdir(), `prd-023-phase0-${Date.now()}.md`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  console.log(`\n${lines.join("\n")}\n\nSaved to ${file}`);
}

run()
  .catch((error) => fail(error instanceof Error ? error.message : String(error)))
  .finally(() => rl.close());
