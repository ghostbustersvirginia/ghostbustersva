/**
 * PRD 018, phase 0: checks how Google Calendar and Drive behave when the site
 * edits an event, before the editor is built. Runs only against a TEST
 * calendar, never the production GBVA Events calendar.
 *
 * Run:  npm run probe:event-edit
 * Setup and the full checklist: docs/EVENT_EDIT_TESTING.md
 *
 * Config (in .env.local or the environment). The calendar and accounts are the
 * PRD 012 ones (docs/CALENDAR_INVITE_TESTING.md):
 *   INVITE_PROBE_CALENDAR_ID   test calendar ID; its name must contain "test"
 *   INVITE_PROBE_ACCOUNTS      test Gmail addresses; the first two are used
 *   INVITE_PROBE_BYSTANDER     another test address, on every event
 *   EVENT_IMAGES_FOLDER_ID     the shared image folder (or EVENT_EDIT_PROBE_FOLDER_ID)
 *   EVENT_EDIT_PROBE_IMAGE     optional JPEG/PNG to upload (default: a site photo)
 *
 * Automated checks print ✔ or ✖. Checks that need eyes on an inbox or a
 * calendar pause and ask what you saw. Results are printed as a Markdown table
 * for PRD 018's "Phase 0 results".
 */
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { memberEnv } from "../src/lib/member-calendar/server/env";
import { getGoogleAccessToken, SCOPES } from "../src/lib/member-calendar/server/google-auth";
import { downloadDriveFile, getDriveFileMeta } from "../src/lib/member-calendar/server/google-api";
import { heroAttachment } from "../src/lib/member-calendar/server/logic";
import { oidcTokenProblem } from "./lib/oidc-token";

type ResponseStatus = "accepted" | "tentative" | "declined" | "needsAction";

interface Attendee {
  email: string;
  responseStatus?: ResponseStatus;
  [field: string]: unknown;
}

interface Attachment {
  fileId?: string;
  fileUrl: string;
  title?: string;
  mimeType?: string;
}

interface EventDateTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}

interface Event {
  id: string;
  etag?: string;
  summary?: string;
  location?: string;
  description?: string;
  start?: EventDateTime;
  end?: EventDateTime;
  attendees?: Attendee[];
  attachments?: Attachment[];
}

interface DriveUpload {
  id: string;
  webViewLink?: string;
  mimeType: string;
  name: string;
}

const CALENDAR_API = "https://www.googleapis.com/calendar/v3";
const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const TITLE_PREFIX = "[PRD 018 test]";
const TIME_ZONE = "America/New_York";

/* --- Config and safety checks ------------------------------------------- */

function fail(message: string): never {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

function listEnv(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const calendarId = process.env.INVITE_PROBE_CALENDAR_ID?.trim() ?? "";
const [responder, apiGuest] = listEnv("INVITE_PROBE_ACCOUNTS");
const [bystander] = listEnv("INVITE_PROBE_BYSTANDER");
const folderId =
  process.env.EVENT_EDIT_PROBE_FOLDER_ID?.trim() || memberEnv.eventImagesFolderId() || "";
const imagePath =
  process.env.EVENT_EDIT_PROBE_IMAGE?.trim() || "src/content/images/ghostbusters-car.jpg";

if (!process.stdin.isTTY) {
  fail(
    "The probe pauses for you to answer an invitation and check inboxes, so it needs an\n" +
      "  interactive terminal. Run `npm run probe:event-edit` in your own terminal window.",
  );
}
if (!calendarId) fail("Set INVITE_PROBE_CALENDAR_ID to the test calendar's ID.");
if (!responder || !apiGuest) fail("Set INVITE_PROBE_ACCOUNTS to at least two test addresses.");
if (!bystander) fail("Set INVITE_PROBE_BYSTANDER to another test address.");
if (!folderId) fail("Set EVENT_IMAGES_FOLDER_ID (or EVENT_EDIT_PROBE_FOLDER_ID).");

const production = (process.env.GBVA_EVENTS_CALENDAR_ID ?? "").trim().toLowerCase();
if (production && calendarId.toLowerCase() === production) {
  fail("INVITE_PROBE_CALENDAR_ID is the production GBVA Events calendar. Use a test calendar.");
}
if (memberEnv.accessMode() !== "delegated") {
  fail("Editing as calendar-automation@ needs GOOGLE_ACCESS_MODE=delegated.");
}
// The run pauses for inbox checks, so the token needs to last a while.
const tokenProblem = oidcTokenProblem(30);
if (tokenProblem) fail(tokenProblem);
const forbidden = new Set(
  [memberEnv.delegatedUser(), ...memberEnv.groupAddresses()].map((e) => e.toLowerCase()),
);
for (const email of [responder, apiGuest, bystander]) {
  if (forbidden.has(email)) {
    fail(`${email} is the automation account or a group, not a test account.`);
  }
}

const imageBytes = (() => {
  try {
    return readFileSync(imagePath);
  } catch {
    return fail(`Can't read the test image at ${imagePath}.`);
  }
})();
const imageType = imageBytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
  ? "image/jpeg"
  : imageBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    ? "image/png"
    : fail(`${imagePath} isn't a JPEG or PNG.`);

/* --- Google APIs -------------------------------------------------------- */

interface Raw {
  status: number;
  text: string;
}

async function rawFetch(url: string, scope: string, init: RequestInit = {}): Promise<Raw> {
  const token = await getGoogleAccessToken([scope]);
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  return { status: res.status, text: await res.text() };
}

async function api<T>(url: string, scope: string, init: RequestInit = {}): Promise<T> {
  const { status, text } = await rawFetch(url, scope, init);
  if (status >= 400) {
    fail(`${init.method ?? "GET"} ${url.split("?")[0]} → ${status}: ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

const events = (path = "") =>
  `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events${path}`;
const eventUrl = (id: string, query = "") =>
  events(`/${encodeURIComponent(id)}${query ? `?${query}` : ""}`);

const calendar = <T>(url: string, init?: RequestInit) => api<T>(url, SCOPES.calendar, init);

async function assertTestCalendar(): Promise<string> {
  const { summary } = await calendar<{ summary?: string }>(`${events()}?maxResults=1`);
  if (!summary || !/test/i.test(summary)) {
    fail(
      `The calendar's name is "${summary ?? ""}". It must contain "test" so production can't be hit by mistake.`,
    );
  }
  return summary;
}

/** A local date-time `daysAhead` days out at `hour`, Eastern. */
function localDateTime(daysAhead: number, hour: number): string {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(d);
  return `${ymd}T${String(hour).padStart(2, "0")}:00:00`;
}

const getEvent = (id: string) => calendar<Event>(eventUrl(id));

/**
 * The site's edit write: only the given fields, If-Match, no emails. Only
 * restoreResponses may send attendees.
 */
async function patchEvent(
  event: Event,
  body: Partial<Event>,
  attachments = false,
  allowAttendees = false,
): Promise<Raw> {
  if ("attendees" in body && !allowAttendees)
    fail("Only the response restore may patch attendees.");
  const query = `sendUpdates=none${attachments ? "&supportsAttachments=true" : ""}`;
  return rawFetch(eventUrl(event.id, query), SCOPES.calendar, {
    method: "PATCH",
    headers: { "If-Match": event.etag ?? "*" },
    body: JSON.stringify(body),
  });
}

async function patchOrFail(
  event: Event,
  body: Partial<Event>,
  attachments = false,
  allowAttendees = false,
) {
  const { status, text } = await patchEvent(event, body, attachments, allowAttendees);
  if (status >= 400) fail(`PATCH ${event.id} → ${status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as Event;
}

async function deleteEvent(id: string) {
  // "all" so the test accounts' calendars are cleaned up too.
  await calendar<void>(eventUrl(id, "sendUpdates=all"), { method: "DELETE" });
}

/** Uploads into the image folder as calendar-automation@ (PRD 018, R4.8). */
async function uploadDriveFile(name: string, mimeType: string, bytes: Buffer) {
  const boundary = `prd018-${Date.now()}`;
  const metadata = JSON.stringify({ name, mimeType, parents: [folderId] });
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const params = new URLSearchParams({
    uploadType: "multipart",
    supportsAllDrives: "true",
    fields: "id,name,mimeType,webViewLink",
  });
  return api<DriveUpload>(`${DRIVE_UPLOAD}?${params}`, SCOPES.driveFile, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
}

/**
 * Guests sign in with personal accounts outside the folder's sharing, so the
 * site makes each uploaded hero viewable by anyone with the link (PRD 018,
 * R4.8). Not discoverable in search; the folder itself stays private.
 */
async function shareWithLink(fileId: string): Promise<Raw> {
  return rawFetch(
    `${DRIVE_API}/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true`,
    SCOPES.driveFile,
    {
      method: "POST",
      body: JSON.stringify({ type: "anyone", role: "reader", allowFileDiscovery: false }),
    },
  );
}

/**
 * In a shared drive, a Contributor can trash files but not delete them (Drive
 * answers DELETE with 404), so cleanup trashes. The drive's own 30-day trash
 * empties it.
 */
async function trashDriveFile(fileId: string): Promise<number> {
  const { status } = await rawFetch(
    `${DRIVE_API}/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,trashed`,
    SCOPES.driveFile,
    { method: "PATCH", body: JSON.stringify({ trashed: true }) },
  );
  return status;
}

const asAttachment = (file: DriveUpload): Attachment => ({
  fileUrl: file.webViewLink ?? `https://drive.google.com/open?id=${file.id}`,
  title: file.name,
  mimeType: file.mimeType,
});

/* --- Results ------------------------------------------------------------ */

const rl = createInterface({ input: process.stdin, output: process.stdout });
const results: { check: string; question: string; result: string }[] = [];
const createdEvents: string[] = [];
const createdFiles: string[] = [];

function check(id: string, question: string, ok: boolean, detail = "") {
  const mark = ok ? "✔" : "✖";
  console.log(`  ${mark} ${id}: ${question}${detail ? ` (${detail})` : ""}`);
  results.push({ check: id, question, result: `${mark} ${detail || (ok ? "yes" : "no")}` });
}

async function observe(id: string, question: string) {
  console.log(`\n  Check ${id}: ${question}`);
  const notes = await rl.question("  What did you see? (Enter to skip) › ");
  results.push({ check: id, question, result: notes.trim() || "—" });
}

async function pause(message: string) {
  await rl.question(`\n${message}\nPress Enter when ready › `);
}

const statuses = (event: Event) =>
  new Map((event.attendees ?? []).map((a) => [a.email.toLowerCase(), a.responseStatus]));

/** Roles, not addresses, so the results table can go in the public repo. */
function role(email: string): string {
  return email === responder
    ? "responder"
    : email === apiGuest
      ? "API guest"
      : email === bystander
        ? "bystander"
        : "other";
}

function sameStatuses(before: Event, after: Event): { ok: boolean; detail: string } {
  const a = statuses(before);
  const b = statuses(after);
  const changed = [...a].filter(([email, status]) => b.get(email) !== status);
  const detail = [...b].map(([email, status]) => `${role(email)}=${status}`).join(", ");
  return { ok: changed.length === 0 && a.size === b.size, detail };
}

/**
 * Google clears every response when the time moves (the event's sequence goes
 * up), whatever else the PATCH says. The site's fix (PRD 018, R5.2): a second
 * silent PATCH that puts back the responses from before the move, only for
 * guests now at needsAction, so an answer given in between is kept. If-Match
 * on the moved event's ETag guards the gap.
 */
function restoredAttendees(before: Event, moved: Event): Attendee[] {
  const old = statuses(before);
  return (moved.attendees ?? []).map((attendee) => {
    const previous = old.get(attendee.email.toLowerCase());
    return attendee.responseStatus === "needsAction" && previous && previous !== "needsAction"
      ? { ...attendee, responseStatus: previous }
      : attendee;
  });
}

/* --- Steps -------------------------------------------------------------- */

/** Checks 1–3: moving the time clears RSVPs, the restore brings them back, nobody is emailed. */
async function timeChange(): Promise<Event> {
  const created = await calendar<Event>(`${events()}?sendUpdates=all`, {
    method: "POST",
    body: JSON.stringify({
      summary: `${TITLE_PREFIX} one-off event`,
      description: "Created by scripts/event-edit-probe.ts (PRD 018, phase 0). Safe to delete.",
      location: "Test venue A",
      start: { dateTime: localDateTime(14, 19), timeZone: TIME_ZONE },
      end: { dateTime: localDateTime(14, 21), timeZone: TIME_ZONE },
      guestsCanSeeOtherGuests: true,
      attendees: [
        { email: responder },
        { email: apiGuest, responseStatus: "tentative" },
        { email: bystander, responseStatus: "accepted" },
      ],
    }),
  });
  createdEvents.push(created.id);
  console.log(`\n→ Created a one-off event (${created.start?.dateTime}), invitations sent.`);
  console.log(`  ${apiGuest} is Maybe (set by the API, as site RSVPs are).`);
  await pause(
    `Sign in as ${responder} and answer Yes to the invitation in Google Calendar or Gmail,\n` +
      "so one RSVP is made by a guest rather than the API. Then clear every test inbox.",
  );

  const before = await getEvent(created.id);
  const answered = statuses(before).get(responder) === "accepted";
  if (!answered) console.log(`  (${responder} isn't Yes yet; the check still runs.)`);

  const moved = await patchOrFail(before, {
    start: { dateTime: localDateTime(15, 18), timeZone: TIME_ZONE },
    end: { dateTime: localDateTime(15, 20), timeZone: TIME_ZONE },
  });
  console.log(`\n→ Moved it a day later and an hour earlier (${moved.start?.dateTime}), silently.`);
  const cleared = sameStatuses(before, moved);
  check(
    "1",
    "Does Google clear responses when the time moves? (Expected: yes; R5.2 restores them.)",
    !cleared.ok,
    cleared.detail,
  );

  await patchOrFail(moved, { attendees: restoredAttendees(before, moved) }, false, true);
  console.log("→ Put the responses back with a second silent save.");
  const after = await getEvent(created.id);
  const kept = sameStatuses(before, after);
  check(
    "1b",
    "After the restore, does every guest have their response from before the move?",
    kept.ok && answered,
    answered
      ? kept.detail
      : `${kept.detail}; the responder hadn't answered, so a Google-made Yes wasn't tested`,
  );

  await pause("Wait a minute, then check every test inbox, and each guest's Google Calendar.");
  await observe(
    "2",
    "Did any guest get an email about the time change or the restore? (Expected: no.)",
  );
  await observe(
    "3",
    `Does the responder's calendar show the new time, still as Yes, without asking again?`,
  );
  return after;
}

/** Checks 4–5: title, location and description edits; stale ETags. */
async function fieldEdits(event: Event): Promise<Event> {
  const edited = await patchOrFail(event, {
    summary: `${TITLE_PREFIX} renamed one-off event`,
    location: "Test venue B",
    description: '<b>Edited</b> by the PRD 018 probe.<br><a href="https://example.com">A link</a>',
  });
  const after = await getEvent(edited.id);
  const kept = sameStatuses(event, after);
  check(
    "4",
    "Do title, location and description edits leave guests and responses alone?",
    kept.ok && after.location === "Test venue B" && (after.summary ?? "").includes("renamed"),
    kept.detail,
  );

  const stale = await patchEvent(event, { location: "Should not save" });
  check(
    "5",
    "Is a PATCH with an out-of-date ETag refused with 412?",
    stale.status === 412,
    `status ${stale.status}`,
  );
  return getEvent(edited.id);
}

/** Checks 6–10: uploading, attaching, replacing and removing the hero image. */
async function imageEdits(event: Event) {
  const stamp = new Date().toISOString().slice(0, 10);
  const flyer = await uploadDriveFile(
    `${stamp} ${TITLE_PREFIX} flyer.txt`,
    "text/plain",
    Buffer.from("PRD 018 probe flyer. Safe to delete.\n"),
  );
  createdFiles.push(flyer.id);
  const image = await uploadDriveFile(
    `${stamp} ${TITLE_PREFIX} ${basename(imagePath)}`,
    imageType,
    imageBytes,
  );
  createdFiles.push(image.id);
  check("6", "Can calendar-automation@ upload into the image folder?", true, `file ${image.id}`);
  const shared = await shareWithLink(image.id);
  check(
    "6b",
    "Can calendar-automation@ make the upload viewable by anyone with the link?",
    shared.status === 200,
    shared.status === 200 ? "shared" : `status ${shared.status}: ${shared.text.slice(0, 120)}`,
  );

  // An existing non-image attachment, as an organizer might have added.
  const withFlyer = await patchOrFail(event, { attachments: [asAttachment(flyer)] }, true);
  // Set the hero: the new image first, other attachments kept.
  const withHero = await patchOrFail(
    withFlyer,
    { attachments: [asAttachment(image), ...(withFlyer.attachments ?? [])] },
    true,
  );
  const read = await getEvent(withHero.id);
  const hero = heroAttachment(read);
  const titles = (read.attachments ?? []).map((a) => a.title).join(", ");
  check(
    "7",
    "Is the uploaded image the hero, with the other attachment kept after it?",
    hero?.fileId === image.id && (read.attachments ?? []).length === 2,
    titles,
  );
  const kept = sameStatuses(event, read);
  check("8", "Does attaching leave responses alone?", kept.ok, kept.detail);

  let readable = false;
  let detail = "";
  try {
    const meta = await getDriveFileMeta(image.id);
    const bytes = meta ? await downloadDriveFile(image.id) : null;
    readable = Boolean(meta && bytes && bytes.byteLength === imageBytes.length);
    detail = meta ? `${meta.mimeType}, ${bytes?.byteLength ?? 0} bytes` : "not found";
  } catch (error) {
    detail = error instanceof Error ? error.message.slice(0, 120) : String(error);
  }
  check("9", "Can the service account read the upload (the image proxy's path)?", readable, detail);

  await observe(
    "9b",
    `In the responder's Google Calendar, does the event show both attachments, and can they open the image? (The flyer isn't shared, like an organizer's file; only the image should open.)`,
  );

  const removed = await patchOrFail(
    read,
    { attachments: (read.attachments ?? []).filter((a) => a.fileId !== image.id) },
    true,
  );
  const afterRemove = await getEvent(removed.id);
  check(
    "10",
    "Does removing the hero keep the other attachment?",
    heroAttachment(afterRemove) === null &&
      (afterRemove.attachments ?? []).some((a) => a.fileId === flyer.id),
    (afterRemove.attachments ?? []).map((a) => a.title).join(", ") || "none",
  );
}

/** Checks 11–12: series edits and overridden occurrences. */
async function seriesEdits() {
  const master = await calendar<Event>(`${events()}?sendUpdates=none`, {
    method: "POST",
    body: JSON.stringify({
      summary: `${TITLE_PREFIX} weekly series`,
      description: "Created by scripts/event-edit-probe.ts (PRD 018, phase 0). Safe to delete.",
      location: "Series venue A",
      start: { dateTime: localDateTime(21, 19), timeZone: TIME_ZONE },
      end: { dateTime: localDateTime(21, 20), timeZone: TIME_ZONE },
      recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
      attendees: [{ email: bystander, responseStatus: "accepted" }],
    }),
  });
  createdEvents.push(master.id);
  const list = async () =>
    (
      await calendar<{ items?: Event[] }>(
        events(`/${encodeURIComponent(master.id)}/instances?maxResults=10`),
      )
    ).items ?? [];

  const [, second] = await list();
  if (!second) fail("The series has no second occurrence.");
  await patchOrFail(second, { location: "Override venue" });
  console.log("\n→ Created a 4-week series, and gave week 2 its own location.");

  const fresh = await getEvent(master.id);
  await patchOrFail(fresh, {
    location: "Series venue B",
    summary: `${TITLE_PREFIX} renamed weekly series`,
  });
  console.log("→ Changed the series' location and title on the master.");

  const after = await list();
  const others = after.filter((e) => e.id !== second.id);
  const overridden = after.find((e) => e.id === second.id);
  check(
    "11",
    "Does a series location change replace week 2's own location too? (Expected: yes; R4.6 warns.)",
    others.every((e) => e.location === "Series venue B") &&
      overridden?.location === "Series venue B",
    after.map((e) => e.location).join(" / "),
  );
  check(
    "12",
    "Does week 2 (location overridden) still take the series' new title?",
    (overridden?.summary ?? "").includes("renamed"),
    overridden?.summary ?? "missing",
  );
}

async function cleanup() {
  const answer = await rl.question(
    "\nDelete the test events and trash the uploaded files now? This sends cancellations to the test accounts. (y/N) › ",
  );
  if (answer.trim().toLowerCase() !== "y") {
    console.log(`→ Kept them. Their titles and file names contain "${TITLE_PREFIX}".`);
    return;
  }
  for (const id of createdEvents) await deleteEvent(id);
  const statuses = await Promise.all(createdFiles.map(trashDriveFile));
  check(
    "13",
    "Can calendar-automation@ trash the files it uploaded?",
    statuses.every((s) => s === 200),
    `status ${statuses.join(", ")}`,
  );
  console.log("→ Deleted the test events and trashed the files.");
}

async function run() {
  const name = await assertTestCalendar();
  console.log(`\nTest calendar: "${name}"`);
  console.log(`Acting as: ${memberEnv.delegatedUser()}`);
  console.log(`Guests: ${responder} (answers in Google), ${apiGuest} (API), ${bystander}`);
  console.log(`Image folder: ${folderId}; test image: ${imagePath} (${imageType})`);

  const event = await timeChange();
  const edited = await fieldEdits(event);
  await imageEdits(edited);
  await seriesEdits();
  await cleanup();

  const lines = [
    `# PRD 018 phase 0 results (${new Date().toISOString().slice(0, 10)})`,
    "",
    `Test calendar: ${name}.`,
    "",
    "| Check | Question | Result |",
    "| --- | --- | --- |",
    ...results.map((r) => `| ${r.check} | ${r.question} | ${r.result.replace(/\|/g, "\\|")} |`),
  ];
  const file = join(tmpdir(), `prd-018-phase0-${Date.now()}.md`);
  writeFileSync(file, `${lines.join("\n")}\n`);
  console.log(`\n${lines.join("\n")}\n\nSaved to ${file}`);
}

run()
  .catch((error) => fail(error instanceof Error ? error.message : String(error)))
  .finally(() => rl.close());
