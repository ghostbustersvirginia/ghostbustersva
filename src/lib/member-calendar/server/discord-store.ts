/**
 * Records for the Discord integration (PRD 010).
 *
 * - OAuth state is short-lived and stays in Redis.
 * - Links and series subscriptions live in Neon (PRD 022, R4).
 *
 * Linking needs both: without either, the write calls throw
 * DiscordStoreUnavailableError and the routes report that linking is
 * unavailable. Reads log failures and return nothing, as they did with Redis.
 */
import { randomBytes } from "node:crypto";
import { getDb, warnDb, type Db } from "../../db/client";
import {
  deleteMemberSeries,
  findDiscordLink,
  insertMemberSeries,
  listMemberSeries,
  normEmail as norm,
  removeDiscordLink,
  upsertDiscordLink,
} from "../../db/discord-links";
import type { DiscordLinkState } from "../types";
import { memberEnv } from "./env";
import { getRedis } from "./store";

/** OAuth state lifetime (R6.2). */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

export class DiscordStoreUnavailableError extends Error {
  constructor() {
    super("Discord linking needs Redis and the database");
    this.name = "DiscordStoreUnavailableError";
  }
}

function redis() {
  const client = getRedis();
  if (!client) throw new DiscordStoreUnavailableError();
  return client;
}

function db(): Db {
  const client = getDb();
  if (!client) throw new DiscordStoreUnavailableError();
  return client;
}

export interface DiscordLink {
  id: string;
  username: string;
  /** ms epoch. */
  linkedAt: number;
}

const stateKey = (state: string) => `discord-oauth-state:${state}`;

/**
 * Until the Redis keys are deleted after the cutover (PRD 022, R6.4), a rerun of
 * the backfill would copy an old Redis link or series back into Neon. Removals
 * therefore clear the Redis copy too. Best effort; drop this once the keys are gone.
 */
async function forgetInRedis(
  remove: (client: NonNullable<ReturnType<typeof getRedis>>) => Promise<unknown>,
) {
  const client = getRedis();
  if (!client) return;
  try {
    await remove(client);
  } catch (error) {
    console.error("[discord] clearing the old Redis copy failed:", error);
  }
}

/* --- OAuth state (R1.2, R1.3, R6.2) ------------------------------------ */

export async function createOAuthState(email: string): Promise<string> {
  const state = randomBytes(24).toString("base64url");
  await redis().set(stateKey(state), norm(email), { ex: OAUTH_STATE_TTL_SECONDS });
  return state;
}

/** Returns the email the state was issued to, deleting it so it can't be reused. */
export async function consumeOAuthState(state: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(state)) return null;
  const email = await redis().getdel<string>(stateKey(state));
  return typeof email === "string" && email ? email : null;
}

/* --- Links (R1.4, R1.5) ------------------------------------------------- */

export async function getDiscordLink(email: string): Promise<DiscordLink | null> {
  const client = getDb();
  if (!client) return null;
  try {
    return await findDiscordLink(client, email);
  } catch (error) {
    warnDb("getDiscordLink", error);
    return null;
  }
}

/**
 * Links a Discord account to a member email. If that Discord account was linked
 * to a different email, that older link is removed (R1.4). A member re-linking a
 * different Discord account replaces their own old link too.
 */
export async function saveDiscordLink(
  email: string,
  identity: { id: string; username: string },
  now = Date.now(),
): Promise<DiscordLink> {
  const link: DiscordLink = { id: identity.id, username: identity.username, linkedAt: now };
  await upsertDiscordLink(db(), email, link);
  // A Discord account taken from another member: clear their old Redis link too.
  await forgetInRedis(async (client) => {
    const owner = await client.get<string>(`discord-user:${identity.id}`);
    if (typeof owner === "string" && owner && owner !== norm(email)) {
      await client.del(`discord-link:${owner}`, `discord-user:${identity.id}`);
    }
  });
  return link;
}

export async function deleteDiscordLink(email: string): Promise<void> {
  await removeDiscordLink(db(), email);
  await forgetInRedis(async (client) => {
    const old = await client.get<{ id?: unknown } | string>(`discord-link:${norm(email)}`);
    const parsed = typeof old === "string" ? (JSON.parse(old) as { id?: unknown }) : old;
    const keys = [`discord-link:${norm(email)}`];
    if (typeof parsed?.id === "string") {
      const owner = await client.get<string>(`discord-user:${parsed.id}`);
      if (owner === norm(email)) keys.push(`discord-user:${parsed.id}`);
    }
    await client.del(...keys);
  });
}

/**
 * Whether the member has a linked Discord account (PRD 024, R1). Null when the
 * lookup fails, so callers can let the member through rather than lock everyone
 * out while Neon is down (PRD 024, R10.4).
 */
export async function hasDiscordLink(email: string): Promise<boolean | null> {
  const client = getDb();
  if (!client) return null;
  try {
    return (await findDiscordLink(client, email)) !== null;
  } catch (error) {
    warnDb("hasDiscordLink", error);
    return null;
  }
}

/* --- Session view (R1.1) ------------------------------------------------ */

/** Linking needs the Discord env vars, Redis and the database (the PRD 010 feature switch). */
export function discordLinkingEnabled(): boolean {
  return memberEnv.discordEnabled() && getRedis() !== null && getDb() !== null;
}

export async function discordLinkState(email: string): Promise<DiscordLinkState> {
  if (!discordLinkingEnabled()) return { enabled: false, username: null };
  const link = await getDiscordLink(email);
  return { enabled: true, username: link?.username ?? null };
}

/* --- Series a member RSVP'd Yes/Maybe to (R4.1–R4.3) -------------------- */

/** Best effort: a failure is logged and never blocks the RSVP's other Discord work. */
export async function addMemberSeries(email: string, seriesKey: string): Promise<void> {
  const client = getDb();
  if (!client) return;
  try {
    await insertMemberSeries(client, email, [seriesKey]);
  } catch (error) {
    warnDb(`addMemberSeries for ${seriesKey}`, error);
  }
}

export async function removeMemberSeries(email: string, seriesKey: string): Promise<void> {
  const client = getDb();
  if (!client) return;
  try {
    await deleteMemberSeries(client, email, seriesKey);
  } catch (error) {
    warnDb(`removeMemberSeries for ${seriesKey}`, error);
    return;
  }
  await forgetInRedis((redisClient) => redisClient.srem(`member-series:${norm(email)}`, seriesKey));
}

export async function getMemberSeries(email: string): Promise<string[]> {
  const client = getDb();
  if (!client) return [];
  try {
    return await listMemberSeries(client, email);
  } catch (error) {
    warnDb("getMemberSeries", error);
    return [];
  }
}
