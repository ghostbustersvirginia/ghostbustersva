/**
 * The three event lists in `#events-calendar` (PRD 016).
 *
 * `renderBoard` is pure: it sorts a year of events into three sections and
 * renders one embed per section. `refreshCalendarBoard` reads the calendar,
 * renders, and creates or edits the bot's three messages, keeping their IDs
 * in Neon (PRD 022, R5.3). Both triggers (the officer menu item and the
 * Automation bot webhook) call it. The lock that keeps two runs apart is in Redis.
 */
import { createHash } from "node:crypto";
import {
  deleteMessage,
  DiscordErrorCode,
  editEmbeds,
  getMessage,
  isDiscordError,
  postEmbeds,
  type DiscordEmbed,
} from "./discord";
import { formatDay } from "./discord-summary";
import { eventDeepLink, getThreadRecordsFollowing, seriesKey } from "./discord-threads";
import { memberEnv } from "./env";
import { listCalendarEvents, type GoogleEvent } from "./google-api";
import { eventEndMs, eventStartMs, isDiscordThreadUrl, threadUrlFromEvent } from "./logic";
import { getDb, type Db } from "../../db/client";
import { insertBoardIfAbsent, saveBoard, selectBoard } from "../../db/discord-threads";
import { getRedis, withLock } from "./store";

const TIME_ZONE = "America/New_York";
const FALLBACK_ORIGIN = "https://ghostbustersva.com";
/** The green from PRD 016b. */
const EMBED_COLOR = 4321431;
/** The old Redis record, read only as a fallback until the key is deleted (PRD 022, R5.6). */
const RECORD_KEY = "discord-calendar-board";
const LOCK_KEY = "discord-calendar-board-lock";

/* --- Sections (R1) ------------------------------------------------------- */

/** `ms` plus `months` calendar months, clamping the day (Jan 31 + 1 → Feb 28). */
export function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.getTime();
}

interface SectionSpec {
  emoji: string;
  name: string;
  /** Months from now: [from, to). */
  from: number;
  to: number;
  /** Show a series once (R1.4). */
  collapseSeries: boolean;
}

export const SECTIONS: readonly SectionSpec[] = [
  { emoji: "📅", name: "Next month", from: 0, to: 1, collapseSeries: false },
  { emoji: "🗓️", name: "1–6 months out", from: 1, to: 6, collapseSeries: true },
  { emoji: "🔭", name: "6–12 months out", from: 6, to: 12, collapseSeries: true },
];

export interface BoardRow {
  event: GoogleEvent;
  /** Dates of the series in this section, when collapsed (R1.4). */
  dates?: number;
}

/**
 * Sorts events into the three sections by start (R1.2), soonest first. Events
 * that started before now and haven't ended go in the first section.
 */
export function sectionRows(events: GoogleEvent[], nowMs: number): BoardRow[][] {
  const bounds = SECTIONS.map((s) => [addMonths(nowMs, s.from), addMonths(nowMs, s.to)] as const);
  const sorted = events
    .filter((e) => e.status !== "cancelled" && Number.isFinite(eventStartMs(e)))
    .filter((e) => eventEndMs(e) > nowMs)
    .sort((a, b) => eventStartMs(a) - eventStartMs(b));

  return SECTIONS.map((spec, i) => {
    const [from, to] = bounds[i];
    const inSection = sorted.filter((e) => {
      const start = eventStartMs(e);
      return (i === 0 || start >= from) && start < to;
    });
    if (!spec.collapseSeries) return inSection.map((event) => ({ event }));

    const rows: BoardRow[] = [];
    const bySeries = new Map<string, BoardRow>();
    for (const event of inSection) {
      if (!event.recurringEventId) {
        rows.push({ event });
        continue;
      }
      const existing = bySeries.get(event.recurringEventId);
      if (existing) {
        existing.dates = (existing.dates ?? 1) + 1;
      } else {
        const row: BoardRow = { event, dates: 1 };
        bySeries.set(event.recurringEventId, row);
        rows.push(row);
      }
    }
    return rows;
  });
}

/* --- Rows (R2, PRD 016b) ------------------------------------------------- */

/** Escapes Markdown so a title can't break its row or link (R2.4). */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_~|[\]()<>#]/g, "\\$&");
}

/** The calendar date an event starts on, in Eastern ("2026-12-20"); all-day by its own date. */
function startDate(event: GoogleEvent): string {
  if (event.start?.date) return event.start.date;
  return nyDate.format(new Date(event.start?.dateTime ?? 0));
}

const nyDate = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE });
const dateParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
});
const clockParts = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
});

function parts(format: Intl.DateTimeFormat, date: Date): Record<string, string> {
  return Object.fromEntries(format.formatToParts(date).map((p) => [p.type, p.value]));
}

/** "Sun, Dec 21" for a calendar date ("2026-12-21"). */
function shortDay(date: string): string {
  return formatDay({ id: "", start: { date } });
}

/** "**12** · _Dec_ · Sat". */
export function formatDateCell(event: GoogleEvent): string {
  const p = parts(dateParts, new Date(`${startDate(event)}T00:00:00Z`));
  return `**${p.day}** · _${p.month}_ · ${p.weekday}`;
}

/** "7:00 PM" as ["7:00", "PM"]. */
function clock(iso: string): [string, string] {
  const p = parts(clockParts, new Date(iso));
  return [`${p.hour}:${p.minute}`, p.dayPeriod ?? ""];
}

/**
 * "12:00-4:00 PM", "11:00 AM-1:00 PM", "All day", or "… → Sun, Dec 21" for
 * events that end on a later day.
 */
export function formatTime(event: GoogleEvent): string {
  const start = event.start?.dateTime;
  const end = event.end?.dateTime;
  if (start) {
    const [from, fromPeriod] = clock(start);
    if (!end) return `${from} ${fromPeriod}`;
    const endDay = nyDate.format(new Date(end));
    const [to, toPeriod] = clock(end);
    if (endDay !== nyDate.format(new Date(start))) {
      return `${from} ${fromPeriod} → ${shortDay(endDay)}`;
    }
    return fromPeriod === toPeriod
      ? `${from}-${to} ${toPeriod}`
      : `${from} ${fromPeriod}-${to} ${toPeriod}`;
  }
  const first = event.start?.date;
  const endDate = event.end?.date;
  if (first && endDate) {
    // All-day end dates are exclusive: the last day is the one before.
    const last = new Date(`${endDate}T00:00:00Z`);
    last.setUTCDate(last.getUTCDate() - 1);
    const lastDate = last.toISOString().slice(0, 10);
    if (lastDate > first) return `All day → ${shortDay(lastDate)}`;
  }
  return "All day";
}

/** Longest field value Discord accepts. */
const FIELD_VALUE_MAX = 1024;

/** "[Title 🔗](calendar) [💬](thread) · 🔁 4 dates". */
export function formatEventCell(row: BoardRow, threadUrl: string | null): string {
  const link = eventDeepLink(row.event.id);
  const extras = [
    threadUrl ? ` [💬](${threadUrl})` : "",
    row.dates && row.dates > 1 ? ` · 🔁 ${row.dates} dates` : "",
  ].join("");
  const room = FIELD_VALUE_MAX - extras.length - link.length - 10;
  let title = escapeMarkdown(row.event.summary ?? "") || "Event";
  if (title.length > room) title = `${title.slice(0, room - 1).replace(/\\$/, "")}…`;
  return `[${title} 🔗](${link})${extras}`;
}

/* --- Embeds (R3.1, PRD 016b) --------------------------------------------- */

/** Column headers, on each embed's first row. */
export const COLUMNS = ["📅 Date", "🕒 Time", "Event"] as const;
/** Discord requires a field name; later rows use a zero-width space. */
const BLANK = "​";
/** 25 fields per embed, 3 per event. */
export const ROWS_PER_EMBED = 8;
/** Per-message limits Discord enforces. */
export const EMBEDS_PER_MESSAGE = 10;
export const MESSAGE_EMBED_CHARS = 6000;

const rangeDay = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  month: "short",
  day: "numeric",
});
const rangeDayYear = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  month: "short",
  day: "numeric",
  year: "numeric",
});
const weekDay = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});

function calendarUrl(): string {
  return new URL("/members/calendar", memberEnv.siteOrigin() || FALLBACK_ORIGIN).toString();
}

/**
 * Heading above the first embed (R3.2). The angle brackets keep Discord from
 * adding a link preview of the site.
 */
export function calendarHeading(url = calendarUrl()): string {
  return `# 📅 [GBVA Member Calendar](<${url}>)`;
}

/** The Sunday that starts the event's week, as "2026-12-13". */
export function weekOf(event: GoogleEvent): string {
  const d = new Date(`${startDate(event)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.toISOString().slice(0, 10);
}

interface Cell {
  row: BoardRow;
  week: string;
  values: [string, string, string];
}

interface Group {
  cells: Cell[];
  /** The group's first week started in the previous embed. */
  continued: boolean;
}

/**
 * Packs rows into embeds of at most ROWS_PER_EMBED, breaking between weeks
 * when a week won't fit, and inside a week only when it alone is too long.
 */
export function packWeeks<T extends { week: string }>(
  cells: T[],
  perEmbed = ROWS_PER_EMBED,
): { cells: T[]; continued: boolean }[] {
  const weeks: T[][] = [];
  for (const cell of cells) {
    const last = weeks[weeks.length - 1];
    if (last && last[0].week === cell.week) last.push(cell);
    else weeks.push([cell]);
  }
  const groups: { cells: T[]; continued: boolean }[] = [];
  let current: { cells: T[]; continued: boolean } | null = null;
  for (const week of weeks) {
    if (current && current.cells.length + week.length <= perEmbed) {
      current.cells.push(...week);
      continue;
    }
    if (current) groups.push(current);
    let rest = week;
    let continued = false;
    while (rest.length > perEmbed) {
      groups.push({ cells: rest.slice(0, perEmbed), continued });
      rest = rest.slice(perEmbed);
      continued = true;
    }
    current = { cells: rest, continued };
  }
  if (current) groups.push(current);
  return groups;
}

/** "Week of Dec 21", "Weeks of Dec 21 – Jan 4", with "(cont.)" for a split week. */
function weekTitle(group: Group): string {
  const first = group.cells[0].week;
  const last = group.cells[group.cells.length - 1].week;
  const day = (week: string) => weekDay.format(new Date(`${week}T00:00:00Z`));
  const title = first === last ? `Week of ${day(first)}` : `Weeks of ${day(first)} – ${day(last)}`;
  return group.continued ? `${title} (cont.)` : title;
}

function fields(cells: Cell[]): NonNullable<DiscordEmbed["fields"]> {
  return cells.flatMap((cell, i) =>
    cell.values.map((value, column) => ({
      name: i === 0 ? COLUMNS[column] : BLANK,
      value,
      inline: true,
    })),
  );
}

/** Characters Discord counts toward the 6,000 per message. */
function embedChars(embed: DiscordEmbed): number {
  return (
    (embed.title?.length ?? 0) +
    (embed.description?.length ?? 0) +
    (embed.footer?.text.length ?? 0) +
    (embed.fields ?? []).reduce((sum, f) => sum + f.name.length + f.value.length, 0)
  );
}

export interface RenderedSection {
  /** Message text above the embeds; only the first message has any. */
  text: string;
  embeds: DiscordEmbed[];
  /** SHA-256 of the text and the embeds without their timestamp (R3.3). */
  hash: string;
  /** Rows in the section, including any cut for length. */
  events: number;
}

const FOOTER = "Times are Eastern · Updated";

/**
 * One section's embeds: the first titled with the section, later ones with
 * their weeks. Rows past Discord's per-message limits are cut from the end
 * and replaced by a pointer to the calendar (R2.5).
 */
function sectionEmbeds(title: string, url: string, cells: Cell[]): DiscordEmbed[] {
  const build = (kept: Cell[], cut: number): DiscordEmbed[] => {
    if (kept.length === 0) {
      return [
        {
          title,
          url,
          color: EMBED_COLOR,
          description:
            cut > 0 ? `${cut} events on the [member calendar](${url})` : "_Nothing scheduled yet._",
        },
      ];
    }
    const embeds: DiscordEmbed[] = packWeeks(kept).map((group, i) => ({
      title: i === 0 ? title : weekTitle(group),
      ...(i === 0 ? { url } : {}),
      color: EMBED_COLOR,
      fields: fields(group.cells),
    }));
    if (cut > 0) {
      embeds[embeds.length - 1].description = `…and ${cut} more on the [member calendar](${url})`;
    }
    return embeds;
  };
  const fits = (embeds: DiscordEmbed[]) =>
    embeds.length <= EMBEDS_PER_MESSAGE &&
    embeds.reduce((sum, e) => sum + embedChars(e), 0) + FOOTER.length <= MESSAGE_EMBED_CHARS;

  let keep = cells.length;
  let embeds = build(cells, 0);
  while (!fits(embeds) && keep > 0) {
    keep--;
    embeds = build(cells.slice(0, keep), cells.length - keep);
  }
  embeds[embeds.length - 1].footer = { text: FOOTER };
  return embeds;
}

/**
 * Renders the three messages. `threadUrls` maps event IDs to their Discord
 * thread links (R2.3).
 */
export function renderBoard(
  events: GoogleEvent[],
  threadUrls: ReadonlyMap<string, string>,
  nowMs = Date.now(),
): RenderedSection[] {
  const url = calendarUrl();
  return sectionRows(events, nowMs).map((rows, i) => {
    const spec = SECTIONS[i];
    const from = addMonths(nowMs, spec.from);
    const to = addMonths(nowMs, spec.to);
    const range = `${rangeDay.format(new Date(from))} – ${rangeDayYear.format(new Date(to))}`;
    const cells: Cell[] = rows.map((row) => ({
      row,
      week: weekOf(row.event),
      values: [
        formatDateCell(row.event),
        formatTime(row.event),
        formatEventCell(row, threadUrls.get(row.event.id) ?? null),
      ],
    }));
    const embeds = sectionEmbeds(`${spec.emoji} ${spec.name} · ${range}`, url, cells);
    const text = i === 0 ? calendarHeading(url) : "";
    const timestamp = new Date(nowMs).toISOString();
    return {
      text,
      embeds: embeds.map((embed, j) => (j === embeds.length - 1 ? { ...embed, timestamp } : embed)),
      hash: createHash("sha256").update(JSON.stringify({ text, embeds })).digest("hex"),
      events: rows.length,
    };
  });
}

/* --- Thread links (R2.3) ------------------------------------------------- */

/** Each event's thread: its own property, then the series' Redis record. */
async function threadUrlsFor(events: GoogleEvent[]): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  const missing: GoogleEvent[] = [];
  for (const event of events) {
    const url = threadUrlFromEvent(event);
    if (url) urls.set(event.id, url);
    else missing.push(event);
  }
  if (missing.length > 0) {
    // Following multi-day pointers, so every day links to the shared thread (PRD 017, R8.1).
    const records = await getThreadRecordsFollowing(missing.map(seriesKey));
    for (const event of missing) {
      const url = records.get(seriesKey(event))?.record.url;
      if (isDiscordThreadUrl(url)) urls.set(event.id, url);
    }
  }
  return urls;
}

/* --- Messages (R3) ------------------------------------------------------- */

interface BoardRecord {
  channelId: string;
  messages: { id: string; hash: string }[];
}

/** Parses the old Redis record. Exported for the backfill. */
export function parseBoardRecord(value: unknown): BoardRecord | null {
  let data = value;
  if (typeof value === "string") {
    try {
      data = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!data || typeof data !== "object") return null;
  const { channelId, messages } = data as Record<string, unknown>;
  if (typeof channelId !== "string" || !Array.isArray(messages)) return null;
  const valid = messages.filter(
    (m): m is { id: string; hash: string } =>
      Boolean(m) && typeof m.id === "string" && typeof m.hash === "string",
  );
  return { channelId, messages: valid };
}

/**
 * The board record from Neon. Until the old Redis key is deleted, a record only
 * in Redis is copied over first, so the board isn't posted again (PRD 022, R5.6).
 */
async function readBoard(db: Db): Promise<BoardRecord | null> {
  const record = await selectBoard(db);
  const redis = getRedis();
  if (record || !redis) return record;
  const legacy = parseBoardRecord(await redis.get(RECORD_KEY));
  if (!legacy) return null;
  await insertBoardIfAbsent(db, legacy);
  return selectBoard(db);
}

export interface BoardResult {
  created: number;
  edited: number;
  unchanged: number;
  /** Rows listed across the three sections. */
  events: number;
}

/** The feature switch (R4.4). */
export function calendarBoardEnabled(): boolean {
  return Boolean(
    memberEnv.discordBotToken() && memberEnv.discordCalendarChannelId() && getRedis() && getDb(),
  );
}

export class CalendarBoardDisabledError extends Error {
  constructor() {
    super("The Discord calendar messages are not configured");
    this.name = "CalendarBoardDisabledError";
  }
}

const isGone = (error: unknown) => isDiscordError(error, DiscordErrorCode.UnknownMessage);

/**
 * Edits the recorded messages in place (R3.5). Returns null if one of them
 * was deleted, so the caller reposts all three (R3.6).
 */
async function editInPlace(
  channelId: string,
  record: BoardRecord,
  sections: RenderedSection[],
): Promise<{ messages: BoardRecord["messages"]; edited: number; unchanged: number } | null> {
  const messages: BoardRecord["messages"] = [];
  let edited = 0;
  let unchanged = 0;
  for (const [i, section] of sections.entries()) {
    const { id, hash } = record.messages[i];
    try {
      if (hash === section.hash) {
        // Unchanged, but make sure it's still there.
        await getMessage(channelId, id);
        unchanged++;
      } else {
        await editEmbeds(channelId, id, section.embeds, section.text);
        edited++;
      }
      messages.push({ id, hash: section.hash });
    } catch (error) {
      if (isGone(error)) return null;
      throw error;
    }
  }
  return { messages, edited, unchanged };
}

async function deleteQuietly(channelId: string, messageId: string): Promise<void> {
  try {
    await deleteMessage(channelId, messageId);
  } catch (error) {
    if (!isGone(error)) console.error(`[discord] couldn't delete board message ${messageId}`);
  }
}

/**
 * Creates or updates the three messages in `#events-calendar` (R3). Throws
 * CalendarBoardDisabledError when the feature isn't configured.
 */
export async function refreshCalendarBoard(nowMs = Date.now()): Promise<BoardResult> {
  const channelId = memberEnv.discordCalendarChannelId();
  const db = getDb();
  if (!channelId || !memberEnv.discordBotToken() || !getRedis() || !db) {
    throw new CalendarBoardDisabledError();
  }

  const timeMin = new Date(nowMs).toISOString();
  const timeMax = new Date(addMonths(nowMs, SECTIONS[SECTIONS.length - 1].to)).toISOString();
  const events = await listCalendarEvents(memberEnv.calendarId(), timeMin, timeMax);
  const sections = renderBoard(events, await threadUrlsFor(events), nowMs);
  const total = sections.reduce((sum, s) => sum + s.events, 0);

  return withLock(
    LOCK_KEY,
    async () => {
      const record = await readBoard(db);
      const sameChannel = record?.channelId === channelId;

      if (sameChannel && record.messages.length === sections.length) {
        const result = await editInPlace(channelId, record, sections);
        if (result) {
          await saveBoard(db, { channelId, messages: result.messages });
          return {
            created: 0,
            edited: result.edited,
            unchanged: result.unchanged,
            events: total,
          };
        }
      }

      // Start over in this channel so the three stay in order (R3.4, R3.6).
      if (sameChannel) {
        for (const { id } of record.messages) await deleteQuietly(channelId, id);
      }
      const messages: BoardRecord["messages"] = [];
      for (const section of sections) {
        const message = await postEmbeds(channelId, section.embeds, section.text);
        messages.push({ id: message.id, hash: section.hash });
        // Saved after each post, so a failure part-way leaves nothing untracked.
        await saveBoard(db, { channelId, messages });
      }
      return { created: messages.length, edited: 0, unchanged: 0, events: total };
    },
    15_000,
  );
}
