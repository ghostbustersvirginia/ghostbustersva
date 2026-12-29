/**
 * Discord thread records, multi-day pointers and the calendar board record in
 * Neon (PRD 022, R5). These take a database and throw; discord-threads.ts and
 * discord-calendar-board.ts wrap them, and the backfill uses them directly.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./client";
import { discordCalendarBoard, discordThreadPointers, discordThreads } from "./schema";

/** Mirrors ThreadRecord in discord-threads.ts; optional fields are left out when unset. */
export interface ThreadRow {
  threadId: string;
  url: string;
  /** ms epoch. */
  createdAt: number;
  messageId?: string;
  contentHash?: string;
  eventSignature?: string;
  cancelledPosted?: boolean;
  days?: string[];
}

export type ThreadRowPatch = Partial<
  Pick<ThreadRow, "messageId" | "contentHash" | "eventSignature" | "cancelledPosted" | "days">
>;

export interface BoardRow {
  channelId: string;
  messages: { id: string; hash: string }[];
}

type DbThread = typeof discordThreads.$inferSelect;

function toRow(row: DbThread): ThreadRow {
  const record: ThreadRow = {
    threadId: row.threadId,
    url: row.url,
    createdAt: row.createdAt.getTime(),
  };
  if (row.messageId) record.messageId = row.messageId;
  if (row.contentHash) record.contentHash = row.contentHash;
  if (row.eventSignature !== null) record.eventSignature = row.eventSignature;
  if (row.cancelledPosted) record.cancelledPosted = true;
  if (row.days && row.days.length > 0) record.days = row.days;
  return record;
}

function toColumns(record: ThreadRow) {
  return {
    threadId: record.threadId,
    url: record.url,
    createdAt: new Date(record.createdAt),
    messageId: record.messageId ?? null,
    contentHash: record.contentHash ?? null,
    eventSignature: record.eventSignature ?? null,
    cancelledPosted: record.cancelledPosted === true,
    days: record.days && record.days.length > 0 ? record.days : null,
  };
}

/* --- Thread records ------------------------------------------------------- */

export async function selectThreads(db: Db, keys: string[]): Promise<Map<string, ThreadRow>> {
  const result = new Map<string, ThreadRow>();
  const unique = [...new Set(keys)];
  if (unique.length === 0) return result;
  const rows = await db
    .select()
    .from(discordThreads)
    .where(inArray(discordThreads.seriesKey, unique));
  for (const row of rows) result.set(row.seriesKey, toRow(row));
  return result;
}

/**
 * Thread keys in a stable order (oldest first), a page at a time after
 * `afterKey`, for jobs that walk every thread.
 */
export async function selectThreadKeysAfter(
  db: Db,
  afterKey: string | null,
  limit: number,
): Promise<string[]> {
  const rows = await db
    .select({ key: discordThreads.seriesKey })
    .from(discordThreads)
    .where(afterKey === null ? undefined : sql`${discordThreads.seriesKey} > ${afterKey}`)
    .orderBy(discordThreads.seriesKey)
    .limit(limit);
  return rows.map((r) => r.key);
}

/** Writes the whole record, replacing any earlier one for the key. */
export async function upsertThread(db: Db, key: string, record: ThreadRow): Promise<void> {
  const columns = toColumns(record);
  await db
    .insert(discordThreads)
    .values({ seriesKey: key, ...columns })
    .onConflictDoUpdate({
      target: discordThreads.seriesKey,
      set: { ...columns, updatedAt: sql`now()` },
    });
}

/** Copies records that Neon doesn't have yet; never overwrites. Returns how many were new. */
export async function insertThreadsIfAbsent(
  db: Db,
  records: [key: string, record: ThreadRow][],
): Promise<number> {
  if (records.length === 0) return 0;
  const added = await db
    .insert(discordThreads)
    .values(records.map(([key, record]) => ({ seriesKey: key, ...toColumns(record) })))
    .onConflictDoNothing()
    .returning({ key: discordThreads.seriesKey });
  return added.length;
}

/**
 * Merges `patch` into the record while it still names `threadId`, in one
 * statement, so a late write can't land on a replacement thread. An `undefined`
 * value clears that field. Returns the merged record, or null.
 */
export async function patchThread(
  db: Db,
  key: string,
  threadId: string,
  patch: ThreadRowPatch,
): Promise<ThreadRow | null> {
  const set: Partial<typeof discordThreads.$inferInsert> = {};
  if ("messageId" in patch) set.messageId = patch.messageId ?? null;
  if ("contentHash" in patch) set.contentHash = patch.contentHash ?? null;
  if ("eventSignature" in patch) set.eventSignature = patch.eventSignature ?? null;
  if ("cancelledPosted" in patch) set.cancelledPosted = patch.cancelledPosted === true;
  if ("days" in patch) set.days = patch.days && patch.days.length > 0 ? patch.days : null;
  const [row] = await db
    .update(discordThreads)
    .set({ ...set, updatedAt: sql`now()` })
    .where(and(eq(discordThreads.seriesKey, key), eq(discordThreads.threadId, threadId)))
    .returning();
  return row ? toRow(row) : null;
}

/** Deletes the record only while it names `threadId`. Returns whether one was deleted. */
export async function deleteThread(db: Db, key: string, threadId: string): Promise<boolean> {
  const deleted = await db
    .delete(discordThreads)
    .where(and(eq(discordThreads.seriesKey, key), eq(discordThreads.threadId, threadId)))
    .returning({ key: discordThreads.seriesKey });
  return deleted.length > 0;
}

/* --- Multi-day pointers --------------------------------------------------- */

export async function selectPointers(db: Db, eventIds: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const unique = [...new Set(eventIds)];
  if (unique.length === 0) return result;
  const rows = await db
    .select()
    .from(discordThreadPointers)
    .where(inArray(discordThreadPointers.eventId, unique));
  for (const row of rows) result.set(row.eventId, row.targetKey);
  return result;
}

/** Points each event at `targetKey`, replacing earlier pointers. */
export async function upsertPointers(db: Db, targetKey: string, eventIds: string[]): Promise<void> {
  const unique = [...new Set(eventIds)];
  if (unique.length === 0) return;
  await db
    .insert(discordThreadPointers)
    .values(unique.map((eventId) => ({ eventId, targetKey })))
    .onConflictDoUpdate({
      target: discordThreadPointers.eventId,
      set: { targetKey: sql`excluded.target_key` },
    });
}

/** Copies pointers Neon doesn't have yet; never overwrites. Returns how many were new. */
export async function insertPointersIfAbsent(
  db: Db,
  pointers: [eventId: string, targetKey: string][],
): Promise<number> {
  if (pointers.length === 0) return 0;
  const added = await db
    .insert(discordThreadPointers)
    .values(pointers.map(([eventId, targetKey]) => ({ eventId, targetKey })))
    .onConflictDoNothing()
    .returning({ id: discordThreadPointers.eventId });
  return added.length;
}

/* --- Calendar board ------------------------------------------------------- */

export async function selectBoard(db: Db): Promise<BoardRow | null> {
  const [row] = await db.select().from(discordCalendarBoard).limit(1);
  return row ? { channelId: row.channelId, messages: row.messages } : null;
}

export async function saveBoard(db: Db, board: BoardRow): Promise<void> {
  await db
    .insert(discordCalendarBoard)
    .values({ id: 1, channelId: board.channelId, messages: board.messages })
    .onConflictDoUpdate({
      target: discordCalendarBoard.id,
      set: { channelId: board.channelId, messages: board.messages, updatedAt: sql`now()` },
    });
}

/** Copies the board record if Neon has none; never overwrites. Returns whether it was new. */
export async function insertBoardIfAbsent(db: Db, board: BoardRow): Promise<boolean> {
  const added = await db
    .insert(discordCalendarBoard)
    .values({ id: 1, channelId: board.channelId, messages: board.messages })
    .onConflictDoNothing()
    .returning({ id: discordCalendarBoard.id });
  return added.length > 0;
}
