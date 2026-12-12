/**
 * The three event lists in `#events-calendar` (PRD 016).
 *
 * `renderBoard` is pure: it sorts a year of events into three sections and
 * renders one embed per section. `refreshCalendarBoard` reads the calendar,
 * renders, and creates or edits the bot's three messages, keeping their IDs
 * in Redis. Both triggers (the officer menu item and the Automation bot
 * webhook) call it.
 */
import { createHash } from "node:crypto";
import {
  deleteMessage,
  DiscordErrorCode,
  editEmbeds,
  EMBED_DESCRIPTION_MAX,
  getMessage,
  isDiscordError,
  postEmbeds,
  type DiscordEmbed,
} from "./discord";
import { formatDay } from "./discord-summary";
import { eventDeepLink, getThreadRecords, seriesKey } from "./discord-threads";
import { memberEnv } from "./env";
import { listCalendarEvents, type GoogleEvent } from "./google-api";
import { eventEndMs, eventStartMs, isDiscordThreadUrl, threadUrlFromEvent } from "./logic";
import { getRedis, withLock } from "./store";

const TIME_ZONE = "America/New_York";
const FALLBACK_ORIGIN = "https://ghostbustersva.com";
/** GBVA green (theme secondary accent). */
const EMBED_COLOR = 0x3d863d;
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

/* --- Rows (R2) ----------------------------------------------------------- */

/** Escapes Markdown so a title can't break its row or link (R2.4). */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_~|[\]()<>#]/g, "\\$&");
}

const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
});
const nyDate = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE });

/** "7:00 PM–9:00 PM", "All day", or "…, through Sun, Dec 21" for multi-day events. */
export function formatTime(event: GoogleEvent): string {
  const start = event.start?.dateTime;
  const end = event.end?.dateTime;
  if (start) {
    const from = clock.format(new Date(start));
    if (!end) return from;
    const sameDay = nyDate.format(new Date(start)) === nyDate.format(new Date(end));
    if (sameDay) return `${from}–${clock.format(new Date(end))}`;
    return `${from}, through ${formatDay({ id: "", start: { dateTime: end } })}`;
  }
  const startDate = event.start?.date;
  const endDate = event.end?.date;
  if (startDate && endDate) {
    // All-day end dates are exclusive: the last day is the one before.
    const last = new Date(`${endDate}T00:00:00Z`);
    last.setUTCDate(last.getUTCDate() - 1);
    const lastDate = last.toISOString().slice(0, 10);
    if (lastDate > startDate) {
      return `All day, through ${formatDay({ id: "", start: { date: lastDate } })}`;
    }
  }
  return "All day";
}

/** One line: date, time, linked title, thread link, and series dates. */
export function renderRow(row: BoardRow, threadUrl: string | null): string {
  const { event } = row;
  const title = escapeMarkdown(event.summary ?? "") || "Event";
  const parts = [
    `**${formatDay(event)}**`,
    formatTime(event),
    `[${title}](${eventDeepLink(event.id)})`,
  ];
  if (threadUrl) parts.push(`[💬 Discussion](${threadUrl})`);
  if (row.dates && row.dates > 1) parts.push(`🔁 ${row.dates} dates`);
  return parts.join(" · ");
}

/* --- Embeds (R3.1) ------------------------------------------------------- */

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

export interface RenderedSection {
  /** Message text above the embed; only the first message has any. */
  text: string;
  embed: DiscordEmbed;
  /** SHA-256 of the text and the embed without its timestamp (R3.3). */
  hash: string;
  /** Rows in the section, including any cut for length. */
  events: number;
}

/** Fits rows into the description, dropping from the end with a pointer (R2.5). */
function describe(lines: string[], url: string): string {
  if (lines.length === 0) return "_Nothing scheduled yet._";
  const all = lines.join("\n");
  if (all.length <= EMBED_DESCRIPTION_MAX) return all;
  for (let keep = lines.length - 1; keep >= 0; keep--) {
    const more = `…and ${lines.length - keep} more on the [member calendar](${url})`;
    const text = [...lines.slice(0, keep), more].join("\n");
    if (text.length <= EMBED_DESCRIPTION_MAX) return text;
  }
  return `…${lines.length} events on the [member calendar](${url})`;
}

/**
 * Renders the three embeds. `threadUrls` maps event IDs to their Discord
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
    const lines = rows.map((row) => renderRow(row, threadUrls.get(row.event.id) ?? null));
    const content = {
      title: `${spec.emoji} ${spec.name} · ${range}`,
      url,
      description: describe(lines, url),
      color: EMBED_COLOR,
      footer: { text: "Times are Eastern · Updated" },
    };
    const text = i === 0 ? calendarHeading(url) : "";
    return {
      text,
      embed: { ...content, timestamp: new Date(nowMs).toISOString() },
      hash: createHash("sha256")
        .update(JSON.stringify({ text, ...content }))
        .digest("hex"),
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
    const records = await getThreadRecords(missing.map(seriesKey));
    for (const event of missing) {
      const url = records.get(seriesKey(event))?.url;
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

function parseRecord(value: unknown): BoardRecord | null {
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

export interface BoardResult {
  created: number;
  edited: number;
  unchanged: number;
  /** Rows listed across the three sections. */
  events: number;
}

/** The feature switch (R4.4). */
export function calendarBoardEnabled(): boolean {
  return Boolean(memberEnv.discordBotToken() && memberEnv.discordCalendarChannelId() && getRedis());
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
        await editEmbeds(channelId, id, [section.embed], section.text);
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
  const redis = getRedis();
  if (!channelId || !memberEnv.discordBotToken() || !redis) {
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
      const record = parseRecord(await redis.get(RECORD_KEY));
      const sameChannel = record?.channelId === channelId;

      if (sameChannel && record.messages.length === sections.length) {
        const result = await editInPlace(channelId, record, sections);
        if (result) {
          await redis.set(RECORD_KEY, JSON.stringify({ channelId, messages: result.messages }));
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
        const message = await postEmbeds(channelId, [section.embed], section.text);
        messages.push({ id: message.id, hash: section.hash });
        // Saved after each post, so a failure part-way leaves nothing untracked.
        await redis.set(RECORD_KEY, JSON.stringify({ channelId, messages }));
      }
      return { created: messages.length, edited: 0, unchanged: 0, events: total };
    },
    15_000,
  );
}
