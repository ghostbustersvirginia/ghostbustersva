/**
 * Removes a member's Discord link (PRD 024, R1.3). Members can't unlink
 * themselves any more, only change accounts; an officer runs this when a member
 * loses their Discord account. The member is asked to link one on their next visit.
 *
 * Run:  npm run discord:unlink -- <member email>
 * Needs DATABASE_URL (and Redis, to clear any old copy) in .env.local.
 */
import { deleteDiscordLink, getDiscordLink } from "../src/lib/member-calendar/server/discord-store";

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !email.includes("@")) {
  console.error("Usage: npm run discord:unlink -- <member email>");
  process.exit(1);
}

const link = await getDiscordLink(email);
if (!link) {
  console.log(`${email} has no Discord link.`);
} else {
  await deleteDiscordLink(email);
  console.log(`Removed ${email}'s link to Discord user ${link.username} (${link.id}).`);
}
