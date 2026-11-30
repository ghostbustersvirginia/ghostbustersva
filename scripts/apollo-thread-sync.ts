/**
 * PRD 015: a one-time move of upcoming events' Discord threads onto the
 * Apollo threads linked from their Google Calendar descriptions.
 *
 * For each upcoming series whose description links to one Apollo thread:
 *  1. points the series' thread record (and the event's private thread URL)
 *     at the Apollo thread;
 *  2. posts a "moved" notice in the bot's old thread, if it had one, and
 *     archives it;
 *  3. adds every linked member with a Yes or Maybe on an upcoming instance to
 *     the Apollo thread, and tracks the series for members who link later;
 *  4. refreshes the live RSVP summary, which posts it in the Apollo thread.
 *
 * Run:  npm run sync:apollo-threads              (dry run: reports, changes nothing)
 *       npm run sync:apollo-threads -- --apply   (makes the changes, once)
 *
 * --apply records a marker in Redis and refuses to run again; add --force to
 * override. Prints titles and counts only, never member emails.
 *
 * Needs the production Google, Redis and Discord settings (.env, .env.local).
 * Google auth uses a Vercel OIDC token: if it has expired, run `vercel link`
 * so it can be refreshed.
 */
import {
  APOLLO_SYNC_MARKER,
  movedNotice,
  planApolloSeries,
  type ApolloSeriesPlan,
} from "../src/lib/member-calendar/server/apollo-threads";
import {
  archiveThread,
  ChannelType,
  channelUrl,
  DiscordErrorCode,
  getChannel,
  isDiscordError,
  postMessage,
  type DiscordChannel,
} from "../src/lib/member-calendar/server/discord";
import { addMemberToThread } from "../src/lib/member-calendar/server/discord-members";
import { requestThreadRefresh } from "../src/lib/member-calendar/server/discord-refresh";
import { addMemberSeries, getDiscordLink } from "../src/lib/member-calendar/server/discord-store";
import {
  getThreadRecord,
  replaceThreadRecord,
  saveThreadUrlOnEvent,
  type ThreadRecord,
} from "../src/lib/member-calendar/server/discord-threads";
import { memberEnv } from "../src/lib/member-calendar/server/env";
import { listCalendarEvents, type GoogleEvent } from "../src/lib/member-calendar/server/google-api";
import { getRedis } from "../src/lib/member-calendar/server/store";

/** Same look-ahead as the summary's series window. */
const WINDOW_MS = 180 * 24 * 60 * 60 * 1000;

const apply = process.argv.includes("--apply");
const force = process.argv.includes("--force");

function fail(message: string): never {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

if (!memberEnv.discordEnabled()) fail("The DISCORD_* settings aren't all set.");
const redis = getRedis() ?? fail("Redis isn't configured (KV_REST_API_* or UPSTASH_REDIS_REST_*).");
const guildId = memberEnv.discordGuildId()!;
const botId = memberEnv.discordClientId()!;

if (apply && !force) {
  const done = await redis.get(APOLLO_SYNC_MARKER);
  if (done) {
    fail(`Already applied (${JSON.stringify(done)}). Add --force to run it again.`);
  }
}

/* --- Plan ---------------------------------------------------------------- */

const calendarId = memberEnv.calendarId();
const now = Date.now();
let events: GoogleEvent[];
try {
  events = await listCalendarEvents(
    calendarId,
    new Date(now).toISOString(),
    new Date(now + WINDOW_MS).toISOString(),
  );
} catch (error) {
  fail(
    `Couldn't read Google Calendar: ${describe(error)}\nIf the OIDC token expired, run \`vercel link\`.`,
  );
}

const plans = planApolloSeries(events, {
  guildId,
  calendarId,
  excluded: memberEnv.groupAddresses(),
});

console.log(`${apply ? "APPLYING" : "DRY RUN"}: ${events.length} upcoming instances,`);
console.log(`${plans.length} series link to a Discord thread.\n`);

type Outcome = "moved" | "already" | "skipped" | "failed";
const tally: Record<Outcome, number> = { moved: 0, already: 0, skipped: 0, failed: 0 };
let membersAdded = 0;

/** The linked thread, or a reason it can't be used. */
async function resolveThread(plan: ApolloSeriesPlan): Promise<DiscordChannel | string> {
  if (plan.threadIds.length > 1) {
    return `links ${plan.threadIds.length} different threads; fix the description and rerun with --force`;
  }
  let channel: DiscordChannel;
  try {
    channel = await getChannel(plan.threadIds[0]);
  } catch (error) {
    if (isDiscordError(error, DiscordErrorCode.UnknownChannel)) {
      return "the linked post has no thread, or it was deleted";
    }
    return `couldn't read the thread: ${describe(error)}`;
  }
  const isThread =
    channel.type === ChannelType.PublicThread || channel.type === ChannelType.PrivateThread;
  if (!isThread || channel.guild_id !== guildId) return "the link isn't to a thread in this server";
  if (channel.owner_id === botId) return "the link is to this bot's own thread";
  return channel;
}

/** Posts the "moved" notice in the old thread and archives it. Never throws. */
async function retireOldThread(old: ThreadRecord, apolloId: string): Promise<string> {
  try {
    await postMessage(old.threadId, movedNotice(apolloId));
    await archiveThread(old.threadId, "Event moved to its Apollo thread");
    return "notice posted, archived";
  } catch (error) {
    if (isDiscordError(error, DiscordErrorCode.UnknownChannel)) return "already deleted";
    return `couldn't retire it: ${describe(error)}`;
  }
}

for (const plan of plans) {
  console.log(`• ${plan.title}`);
  const resolved = await resolveThread(plan);
  if (typeof resolved === "string") {
    console.log(`    skipped: ${resolved}\n`);
    tally.skipped++;
    continue;
  }
  const apolloId = resolved.id;
  const current = await getThreadRecord(plan.key);
  const already = current?.threadId === apolloId;

  const links = await Promise.all(plan.members.map((email) => getDiscordLink(email)));
  const linked = links.filter((link) => link !== null).length;
  console.log(`    Apollo thread: "${resolved.name ?? apolloId}"`);
  console.log(
    `    current thread: ${already ? "already the Apollo thread" : current ? "the bot's own thread" : "none"}`,
  );
  console.log(`    Yes/Maybe RSVPs: ${plan.members.length} (${linked} with Discord linked)`);

  if (!apply) {
    console.log("");
    continue;
  }

  try {
    let record: ThreadRecord;
    if (current && already) {
      record = current;
    } else {
      record = await replaceThreadRecord(plan.key, {
        threadId: apolloId,
        url: channelUrl(guildId, apolloId),
      });
      await saveThreadUrlOnEvent(plan.key, record.url);
      if (current) console.log(`    old thread: ${await retireOldThread(current, apolloId)}`);
    }

    let added = 0;
    for (const [i, email] of plan.members.entries()) {
      await addMemberSeries(email, plan.key);
      const link = links[i];
      if (!link) continue;
      const result = await addMemberToThread(plan.key, record, link.id);
      if (result === "added") added++;
      else console.log(`    a member wasn't added: ${result}`);
    }
    membersAdded += added;
    console.log(`    members added: ${added}`);

    const refresh = await requestThreadRefresh(plan.key);
    console.log(`    summary: ${refresh}\n`);
    tally[already ? "already" : "moved"]++;
  } catch (error) {
    console.log(`    failed: ${describe(error)}\n`);
    tally.failed++;
  }
}

console.log(
  `Moved ${tally.moved}, already linked ${tally.already}, skipped ${tally.skipped}, failed ${tally.failed}.`,
);
if (apply) {
  console.log(`Members added to Apollo threads: ${membersAdded}.`);
  await redis.set(
    APOLLO_SYNC_MARKER,
    JSON.stringify({ at: new Date().toISOString(), ...tally, membersAdded }),
  );
} else {
  console.log("Nothing was changed. Rerun with --apply to make these changes.");
}
