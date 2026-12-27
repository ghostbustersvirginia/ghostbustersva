/**
 * PRD 024, phase 0: checks how Google Calendar treats an attendee displayName the
 * site writes, before display names replace Google names (R4). Runs only against
 * the PRD 012 TEST calendar, never the production GBVA Events calendar.
 *
 * Run, one step at a time, checking the test accounts between steps:
 *   npm run probe:member-profile -- create   event with named attendees, invites sent
 *   npm run probe:member-profile -- rename   patch every name, sendUpdates=none
 *   npm run probe:member-profile -- rename-put    the same through events.update (PUT)
 *   npm run probe:member-profile -- rename-readd  remove, then re-add, each silent
 *   npm run probe:member-profile -- read     read the names back again
 *   npm run probe:member-profile -- cleanup  delete the event (sends cancellations)
 *
 * Config: the PRD 012 settings (docs/CALENDAR_INVITE_TESTING.md):
 *   INVITE_PROBE_CALENDAR_ID, INVITE_PROBE_ACCOUNTS, INVITE_PROBE_BYSTANDER
 *
 * Uses the site's own Google auth (delegated as GOOGLE_DELEGATED_USER).
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memberEnv } from "../src/lib/member-calendar/server/env";
import { getGoogleAccessToken, SCOPES } from "../src/lib/member-calendar/server/google-auth";

type ResponseStatus = "accepted" | "tentative" | "declined" | "needsAction";

interface Attendee {
  email: string;
  displayName?: string;
  responseStatus?: ResponseStatus;
}

interface Event {
  id: string;
  htmlLink?: string;
  attendees?: Attendee[];
  start?: { dateTime?: string };
}

interface State {
  eventId: string;
  /** email → the name the site last wrote. */
  names: Record<string, string>;
  /** email → the status the site wrote. */
  statuses: Record<string, ResponseStatus>;
}

const API = "https://www.googleapis.com/calendar/v3";
const TITLE = "[PRD 024 test] attendee display names";
const TIME_ZONE = "America/New_York";
const STATE_FILE = join(tmpdir(), "prd-024-phase0.json");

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
const accounts = listEnv("INVITE_PROBE_ACCOUNTS");
const [bystander] = listEnv("INVITE_PROBE_BYSTANDER");

if (!calendarId) fail("Set INVITE_PROBE_CALENDAR_ID to the test calendar's ID.");
if (accounts.length === 0) fail("Set INVITE_PROBE_ACCOUNTS to one or more test Gmail addresses.");
if (!bystander) fail("Set INVITE_PROBE_BYSTANDER to another test address.");

const production = (process.env.GBVA_EVENTS_CALENDAR_ID ?? "").trim().toLowerCase();
if (production && calendarId.toLowerCase() === production) {
  fail("INVITE_PROBE_CALENDAR_ID is the production GBVA Events calendar. Use a test calendar.");
}
if (memberEnv.accessMode() !== "delegated") {
  fail("Adding attendees needs GOOGLE_ACCESS_MODE=delegated (set it for this run).");
}
const forbidden = new Set(
  [memberEnv.delegatedUser(), ...memberEnv.groupAddresses()].map((e) => e.toLowerCase()),
);
for (const email of [...accounts, bystander]) {
  if (forbidden.has(email))
    fail(`${email} is the automation account or a group, not a test account.`);
}

/* --- Calendar API ------------------------------------------------------- */

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await getGoogleAccessToken([SCOPES.calendar]);
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!res.ok)
    fail(`Google API ${init.method ?? "GET"} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const events = (path = "") => `/calendars/${encodeURIComponent(calendarId)}/events${path}`;

async function assertTestCalendar(): Promise<string> {
  const { summary } = await api<{ summary?: string }>(`${events()}?maxResults=1`);
  if (!summary || !/test/i.test(summary)) {
    fail(`The calendar's name is "${summary ?? ""}". It must contain "test".`);
  }
  return summary;
}

function localDateTime(daysAhead: number, hour: number): string {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(d);
  return `${ymd}T${String(hour).padStart(2, "0")}:00:00`;
}

const getEvent = (id: string) => api<Event>(events(`/${encodeURIComponent(id)}`));

/* --- State -------------------------------------------------------------- */

function loadState(): State {
  if (!existsSync(STATE_FILE)) fail(`No probe event yet. Run the "create" step first.`);
  return JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
}

const saveState = (state: State) => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));

/** Prints what Google returns against what the site wrote. */
function report(event: Event, state: State) {
  console.log("\n| Attendee | Site wrote | Google returns | Status wrote | Status now |");
  console.log("| --- | --- | --- | --- | --- |");
  for (const a of event.attendees ?? []) {
    const email = a.email.toLowerCase();
    const wrote = state.names[email] ?? "(none)";
    const status = state.statuses[email] ?? "—";
    console.log(
      `| ${email} | ${wrote} | ${a.displayName ?? "(none)"} | ${status} | ${a.responseStatus ?? "—"} |`,
    );
  }
  const kept = Object.entries(state.names).every(
    ([email, name]) =>
      event.attendees?.find((a) => a.email.toLowerCase() === email)?.displayName === name,
  );
  console.log(`\nEvery name kept as written: ${kept ? "yes" : "NO"}`);
}

/* --- Steps -------------------------------------------------------------- */

async function create() {
  if (existsSync(STATE_FILE)) fail(`A probe event already exists. Run "cleanup" first.`);
  const name = await assertTestCalendar();
  const names = Object.fromEntries(accounts.map((e, i) => [e, `PRD 024 Name A${i + 1}`]));
  const statuses = Object.fromEntries(
    accounts.map((e, i) => [e, i === 1 ? "tentative" : "accepted"]),
  ) as Record<string, ResponseStatus>;

  // Like an RSVP on the site: named attendee, status set, invitations sent.
  const event = await api<Event>(`${events()}?sendUpdates=all`, {
    method: "POST",
    body: JSON.stringify({
      summary: TITLE,
      description: "Created by scripts/member-profile-probe.ts (PRD 024, phase 0). Safe to delete.",
      start: { dateTime: localDateTime(14, 19), timeZone: TIME_ZONE },
      end: { dateTime: localDateTime(14, 20), timeZone: TIME_ZONE },
      guestsCanSeeOtherGuests: true,
      attendees: [
        { email: bystander, responseStatus: "accepted" },
        ...accounts.map((email) => ({
          email,
          displayName: names[email],
          responseStatus: statuses[email],
        })),
      ],
    }),
  });
  const state: State = { eventId: event.id, names, statuses };
  saveState(state);

  console.log(`\nTest calendar: "${name}"`);
  console.log(`Created ${event.id} (${event.start?.dateTime}), invitations sent.`);
  report(await getEvent(event.id), state);
}

async function rename() {
  const state = loadState();
  const current = await getEvent(state.eventId);
  state.names = Object.fromEntries(accounts.map((e, i) => [e, `PRD 024 Name B${i + 1}`]));
  // Only the names change; each attendee keeps the status Google has now.
  const attendees = (current.attendees ?? []).map((a) => {
    const email = a.email.toLowerCase();
    return state.names[email] ? { ...a, displayName: state.names[email] } : a;
  });
  for (const a of current.attendees ?? []) {
    const email = a.email.toLowerCase();
    if (a.responseStatus) state.statuses[email] = a.responseStatus;
  }
  await api<Event>(events(`/${encodeURIComponent(state.eventId)}?sendUpdates=none`), {
    method: "PATCH",
    body: JSON.stringify({ attendees }),
  });
  saveState(state);
  console.log("\nRenamed every test attendee with sendUpdates=none.");
  report(await getEvent(state.eventId), state);
}

/** Rename through events.update (PUT), sending the whole event back. */
async function renamePut() {
  const state = loadState();
  const current = await getEvent(state.eventId);
  state.names = Object.fromEntries(accounts.map((e, i) => [e, `PRD 024 Name C${i + 1}`]));
  const body = {
    ...current,
    attendees: (current.attendees ?? []).map((a) => {
      const email = a.email.toLowerCase();
      return state.names[email] ? { ...a, displayName: state.names[email] } : a;
    }),
  };
  await api<Event>(events(`/${encodeURIComponent(state.eventId)}?sendUpdates=none`), {
    method: "PUT",
    body: JSON.stringify(body),
  });
  saveState(state);
  console.log("\nRenamed every test attendee with events.update (PUT), sendUpdates=none.");
  report(await getEvent(state.eventId), state);
}

/** Rename by removing each test attendee, then adding them back named, both silent. */
async function renameReadd() {
  const state = loadState();
  const current = await getEvent(state.eventId);
  state.names = Object.fromEntries(accounts.map((e, i) => [e, `PRD 024 Name D${i + 1}`]));
  const isTest = (a: Attendee) => Boolean(state.names[a.email.toLowerCase()]);
  const others = (current.attendees ?? []).filter((a) => !isTest(a));
  const path = events(`/${encodeURIComponent(state.eventId)}?sendUpdates=none`);
  await api<Event>(path, { method: "PATCH", body: JSON.stringify({ attendees: others }) });
  const readded = (current.attendees ?? []).filter(isTest).map((a) => ({
    email: a.email,
    displayName: state.names[a.email.toLowerCase()],
    responseStatus: a.responseStatus,
  }));
  await api<Event>(path, {
    method: "PATCH",
    body: JSON.stringify({ attendees: [...others, ...readded] }),
  });
  saveState(state);
  console.log("\nRemoved and re-added every test attendee, named, sendUpdates=none.");
  report(await getEvent(state.eventId), state);
}

async function read() {
  const state = loadState();
  report(await getEvent(state.eventId), state);
}

async function cleanup() {
  const state = loadState();
  await api<void>(events(`/${encodeURIComponent(state.eventId)}?sendUpdates=all`), {
    method: "DELETE",
  });
  rmSync(STATE_FILE);
  console.log("\nDeleted the probe event; the test accounts get cancellations.");
}

const steps: Record<string, () => Promise<void>> = {
  create,
  rename,
  "rename-put": renamePut,
  "rename-readd": renameReadd,
  read,
  cleanup,
};
const step = steps[process.argv[2] ?? ""];
if (!step) fail(`Pass a step: ${Object.keys(steps).join(", ")}.`);
step().catch((error) => fail(error instanceof Error ? error.message : String(error)));
