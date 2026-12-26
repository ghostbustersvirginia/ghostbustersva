/**
 * Copies Redis records into Neon (PRD 022, R6). Used by scripts/backfill-neon.ts.
 *
 * Inserts do nothing on conflict with each table's unique key, so a run can be
 * repeated: a second run should insert nothing. A key counts as copied when
 * every entry in it is in Neon (inserted now or already there); only those keys
 * are offered for deletion.
 */
import type { PhotoUploadLogEntry } from "../member-calendar/photos";
import type { EventEditAuditEntry } from "../member-calendar/server/event-edit";
import type { LateChangeRecord } from "../member-calendar/server/records";
import type { Db } from "./client";
import { parseBoardRecord } from "../member-calendar/server/discord-calendar-board";
import { parseRecord as parseThreadRecord } from "../member-calendar/server/discord-threads";
import { insertDiscordLinkIfAbsent, insertMemberSeries } from "./discord-links";
import {
  insertBoardIfAbsent,
  insertPointersIfAbsent,
  insertThreadsIfAbsent,
  type ThreadRow,
} from "./discord-threads";
import { insertEventEdits, insertLateChanges, insertPhotoUpload } from "./logs";

/** The few Redis calls the backfill needs; @upstash/redis's client fits. */
export interface BackfillRedis {
  scan(
    cursor: string | number,
    options: { match: string; count?: number },
  ): Promise<[string | number, string[]]>;
  lrange<T = unknown>(key: string, start: number, stop: number): Promise<T[]>;
  get<T = unknown>(key: string): Promise<T | null>;
  smembers(key: string): Promise<unknown[]>;
  del(...keys: string[]): Promise<number>;
}

export type BackfillGroup = "logs" | "discord-links" | "discord-threads";
export const BACKFILL_GROUPS: BackfillGroup[] = ["logs", "discord-links", "discord-threads"];

export interface TableReport {
  table: string;
  read: number;
  inserted: number;
  alreadyThere: number;
  skipped: { key: string; reason: string }[];
}

export interface BackfillReport {
  tables: TableReport[];
  /** Redis keys whose every entry is in Neon. Empty on a dry run. */
  copiedKeys: string[];
}

const EDIT_KEY = "event-edits";
const LATE_PREFIX = "rsvp-late-changes:";
const PHOTO_PREFIX = "photo-uploads:";
const PHOTO_TOTAL_PREFIX = "photo-uploads-total:";
const CHUNK = 500;

export async function scanKeys(redis: BackfillRedis, match: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | number = 0;
  do {
    const [next, batch]: [string | number, string[]] = await redis.scan(cursor, {
      match,
      count: 500,
    });
    keys.push(...batch);
    cursor = next;
  } while (String(cursor) !== "0");
  return [...new Set(keys)].sort();
}

/** Upstash parses JSON list items itself; other clients return strings. */
function parse(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isString = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isTime = (v: unknown) => isString(v) && !Number.isNaN(Date.parse(v));

function editProblem(v: unknown): string | null {
  if (!isObject(v)) return "not a JSON object";
  if (!isTime(v.at)) return "missing or invalid at";
  if (!isString(v.editor) || !isString(v.eventId) || !isString(v.scope)) {
    return "missing editor, eventId or scope";
  }
  if (!Array.isArray(v.fields)) return "missing fields";
  if (v.action !== undefined && v.action !== "edit" && v.action !== "create") {
    return "unknown action";
  }
  return null;
}

function lateProblem(v: unknown): string | null {
  if (!isObject(v)) return "not a JSON object";
  if (!isTime(v.changedAt)) return "missing or invalid changedAt";
  for (const field of ["eventId", "memberEmail", "previousStatus", "newStatus"]) {
    if (!isString(v[field])) return `missing ${field}`;
  }
  if (v.source !== "site" && v.source !== "google") return "unknown source";
  if (typeof v.minutesBeforeStart !== "number") return "missing minutesBeforeStart";
  return null;
}

function photoProblem(v: unknown): string | null {
  if (!isObject(v)) return "not a JSON object";
  if (!isTime(v.at)) return "missing or invalid at";
  if (!isString(v.email)) return "missing email";
  if (!Array.isArray(v.photos)) return "missing photos";
  if (v.photos.some((p) => !isObject(p) || !isString(p.mediaItemId))) {
    return "a photo has no mediaItemId";
  }
  return null;
}

interface Checked<T> {
  key: string;
  good: T[];
  skipped: { key: string; reason: string }[];
}

async function readList<T>(
  redis: BackfillRedis,
  key: string,
  problem: (v: unknown) => string | null,
): Promise<Checked<T>> {
  const raw = await redis.lrange<unknown>(key, 0, -1);
  const good: T[] = [];
  const skipped: { key: string; reason: string }[] = [];
  for (const item of raw) {
    const value = parse(item);
    const reason = problem(value);
    if (reason) skipped.push({ key, reason });
    else good.push(value as T);
  }
  return { key, good, skipped };
}

async function insertChunks<T>(
  items: T[],
  insert: (chunk: T[]) => Promise<number>,
): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < items.length; i += CHUNK) inserted += await insert(items.slice(i, i + CHUNK));
  return inserted;
}

function tableReport(table: string, lists: Checked<unknown>[], inserted: number): TableReport {
  const read = lists.reduce((n, list) => n + list.good.length + list.skipped.length, 0);
  const skipped = lists.flatMap((list) => list.skipped);
  const good = read - skipped.length;
  return { table, read, inserted, alreadyThere: good - inserted, skipped };
}

/** Logs group (R3): event edits, late RSVP changes, photo uploads. */
async function backfillLogs(redis: BackfillRedis, db: Db, apply: boolean): Promise<BackfillReport> {
  const edits = await readList<EventEditAuditEntry>(redis, EDIT_KEY, editProblem);
  const lateLists = await Promise.all(
    (await scanKeys(redis, `${LATE_PREFIX}*`)).map((key) =>
      readList<LateChangeRecord>(redis, key, lateProblem),
    ),
  );
  const photoLists = await Promise.all(
    (await scanKeys(redis, `${PHOTO_PREFIX}*`)).map((key) =>
      readList<PhotoUploadLogEntry>(redis, key, photoProblem),
    ),
  );

  let editInserted = 0;
  let lateInserted = 0;
  let photoInserted = 0;
  if (apply) {
    editInserted = await insertChunks(edits.good, (chunk) => insertEventEdits(db, chunk));
    for (const list of lateLists) {
      lateInserted += await insertChunks(list.good, (chunk) => insertLateChanges(db, chunk));
    }
    for (const list of photoLists) {
      const eventId = list.key.slice(PHOTO_PREFIX.length);
      // Redis lists are newest first; insert oldest first so ids follow time.
      const oldestFirst = [...list.good].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      for (const entry of oldestFirst) {
        if (await insertPhotoUpload(db, eventId, entry)) photoInserted++;
      }
    }
  }

  const tables = [
    tableReport("event_edits", [edits], editInserted),
    tableReport("late_rsvp_changes", lateLists, lateInserted),
    tableReport("photo_uploads", photoLists, photoInserted),
  ];
  if (!apply) {
    for (const table of tables) table.alreadyThere = 0;
    return { tables, copiedKeys: [] };
  }

  const complete = (list: Checked<unknown>) => list.skipped.length === 0;
  const copiedKeys = [
    ...(complete(edits) && edits.good.length > 0 ? [EDIT_KEY] : []),
    ...lateLists.filter(complete).map((list) => list.key),
    ...photoLists
      .filter(complete)
      .flatMap((list) => [list.key, PHOTO_TOTAL_PREFIX + list.key.slice(PHOTO_PREFIX.length)]),
  ];
  return { tables, copiedKeys };
}

/* --- Discord links and series (R4) ---------------------------------------- */

const LINK_PREFIX = "discord-link:";
const USER_PREFIX = "discord-user:";
const SERIES_PREFIX = "member-series:";

function linkProblem(v: unknown): string | null {
  if (!isObject(v)) return "not a JSON object";
  if (!isString(v.id) || !isString(v.username)) return "missing id or username";
  return null;
}

/**
 * Links: a member who already has a link in Neon keeps it, and a Discord account
 * another member has linked since stays theirs. Both count as already there.
 * The reverse keys (discord-user:*) hold nothing Neon needs; they're deleted
 * with the links once every link is copied.
 */
async function backfillDiscordLinks(
  redis: BackfillRedis,
  db: Db,
  apply: boolean,
): Promise<BackfillReport> {
  const linkKeys = await scanKeys(redis, `${LINK_PREFIX}*`);
  const links: Checked<{ id: string; username: string; linkedAt?: unknown }>[] = [];
  for (const key of linkKeys) {
    const value = parse(await redis.get(key));
    const reason = linkProblem(value);
    links.push(
      reason
        ? { key, good: [], skipped: [{ key, reason }] }
        : {
            key,
            good: [value as { id: string; username: string; linkedAt?: unknown }],
            skipped: [],
          },
    );
  }
  const seriesKeys = await scanKeys(redis, `${SERIES_PREFIX}*`);
  const series: Checked<string>[] = [];
  for (const key of seriesKeys) {
    const members = await redis.smembers(key);
    series.push({
      key,
      good: members.filter(isString),
      skipped: members.filter((m) => !isString(m)).map(() => ({ key, reason: "not a string" })),
    });
  }

  let linkInserted = 0;
  let seriesInserted = 0;
  if (apply) {
    for (const list of links) {
      for (const link of list.good) {
        const outcome = await insertDiscordLinkIfAbsent(db, list.key.slice(LINK_PREFIX.length), {
          id: link.id,
          username: link.username,
          linkedAt: typeof link.linkedAt === "number" ? link.linkedAt : 0,
        });
        if (outcome === "inserted") linkInserted++;
      }
    }
    for (const list of series) {
      seriesInserted += await insertMemberSeries(
        db,
        list.key.slice(SERIES_PREFIX.length),
        list.good,
      );
    }
  }

  const tables = [
    tableReport("discord_links", links, linkInserted),
    tableReport("member_series", series, seriesInserted),
  ];
  if (!apply) {
    for (const table of tables) table.alreadyThere = 0;
    return { tables, copiedKeys: [] };
  }

  const complete = (list: Checked<unknown>) => list.skipped.length === 0;
  const allLinksCopied = links.every(complete);
  const copiedKeys = [
    ...links.filter(complete).map((list) => list.key),
    ...(allLinksCopied ? await scanKeys(redis, `${USER_PREFIX}*`) : []),
    ...series.filter(complete).map((list) => list.key),
  ];
  return { tables, copiedKeys };
}

/* --- Discord message records (R5) ----------------------------------------- */

const THREAD_PREFIX = "discord-thread:";
const POINTER_PREFIX = "discord-thread-group:";
const BOARD_KEY = "discord-calendar-board";

async function readKeyed<T>(
  redis: BackfillRedis,
  keys: string[],
  parseValue: (v: unknown) => T | null,
  reason: string,
): Promise<Checked<T>[]> {
  const lists: Checked<T>[] = [];
  for (const key of keys) {
    const value = parseValue(await redis.get(key));
    lists.push(
      value === null
        ? { key, good: [], skipped: [{ key, reason }] }
        : { key, good: [value], skipped: [] },
    );
  }
  return lists;
}

/**
 * Thread records, multi-day pointers and the board record. Never overwrites
 * Neon: since the switch, the site writes there, and reads copy anything still
 * only in Redis (R5.6), so the backfill just finishes the job.
 */
async function backfillDiscordThreads(
  redis: BackfillRedis,
  db: Db,
  apply: boolean,
): Promise<BackfillReport> {
  const threads = await readKeyed(
    redis,
    await scanKeys(redis, `${THREAD_PREFIX}*`),
    parseThreadRecord,
    "not a thread record",
  );
  const pointers = await readKeyed(
    redis,
    await scanKeys(redis, `${POINTER_PREFIX}*`),
    (v) => (typeof v === "string" && v ? v : null),
    "empty pointer",
  );
  const boards = await readKeyed(
    redis,
    await scanKeys(redis, BOARD_KEY),
    parseBoardRecord,
    "not a board record",
  );

  let threadInserted = 0;
  let pointerInserted = 0;
  let boardInserted = 0;
  if (apply) {
    const rows = threads.flatMap((list) =>
      list.good.map((record): [string, ThreadRow] => [
        list.key.slice(THREAD_PREFIX.length),
        record,
      ]),
    );
    threadInserted = await insertChunks(rows, (chunk) => insertThreadsIfAbsent(db, chunk));
    const pairs = pointers.flatMap((list) =>
      list.good.map((target): [string, string] => [list.key.slice(POINTER_PREFIX.length), target]),
    );
    pointerInserted = await insertChunks(pairs, (chunk) => insertPointersIfAbsent(db, chunk));
    for (const list of boards) {
      for (const board of list.good) if (await insertBoardIfAbsent(db, board)) boardInserted++;
    }
  }

  const tables = [
    tableReport("discord_threads", threads, threadInserted),
    tableReport("discord_thread_pointers", pointers, pointerInserted),
    tableReport("discord_calendar_board", boards, boardInserted),
  ];
  if (!apply) {
    for (const table of tables) table.alreadyThere = 0;
    return { tables, copiedKeys: [] };
  }
  const complete = (list: Checked<unknown>) => list.skipped.length === 0;
  const copiedKeys = [threads, pointers, boards].flatMap((lists) =>
    lists.filter(complete).map((list) => list.key),
  );
  return { tables, copiedKeys };
}

export async function backfill(
  group: BackfillGroup,
  redis: BackfillRedis,
  db: Db,
  { apply }: { apply: boolean },
): Promise<BackfillReport> {
  switch (group) {
    case "logs":
      return backfillLogs(redis, db, apply);
    case "discord-links":
      return backfillDiscordLinks(redis, db, apply);
    case "discord-threads":
      return backfillDiscordThreads(redis, db, apply);
  }
}

/** Deletes keys already copied to Neon, in batches. Returns how many were deleted. */
export async function deleteCopiedKeys(redis: BackfillRedis, keys: string[]): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < keys.length; i += 100) deleted += await redis.del(...keys.slice(i, i + 100));
  return deleted;
}
