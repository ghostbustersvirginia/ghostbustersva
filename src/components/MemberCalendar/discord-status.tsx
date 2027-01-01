/**
 * Discord link notices for the member pages (PRD 010, R1.3). Linking starts
 * from the user menu (PRD 011, R1) or the member's own profile (PRD 024, R1).
 */
import type { DiscordLinkStatus } from "../../lib/member-calendar/types";

export const DISCORD_STATUS_MESSAGES: Record<
  DiscordLinkStatus,
  { tone: "ok" | "warn" | "error"; text: string }
> = {
  linked: {
    tone: "ok",
    text: "Discord linked. You'll be added to the Discord thread for events you RSVP Yes or Maybe to, including ones you've already RSVP'd to.",
  },
  unlinked: {
    tone: "ok",
    text: "Discord unlinked. You stay in the threads you're already in, and won't be added to new ones.",
  },
  cancelled: { tone: "warn", text: "Discord linking was cancelled." },
  expired: { tone: "warn", text: "That Discord link attempt expired. Please try again." },
  unavailable: { tone: "warn", text: "Discord linking isn't available right now." },
  error: { tone: "error", text: "Couldn't link Discord. Please try again." },
};

/** Reads and strips `?discord=<status>` left by the link callback. */
export function takeDiscordStatus(): DiscordLinkStatus | null {
  if (typeof window === "undefined") return null;
  const url = new URL(window.location.href);
  const value = url.searchParams.get("discord");
  if (!value) return null;
  url.searchParams.delete("discord");
  window.history.replaceState(window.history.state, "", url.toString());
  return value in DISCORD_STATUS_MESSAGES ? (value as DiscordLinkStatus) : null;
}

/** The result of a Discord link attempt, shown once on the page it returned to. */
export function DiscordStatusNotice({ status }: { status: DiscordLinkStatus }) {
  const { tone, text } = DISCORD_STATUS_MESSAGES[status];
  return (
    <p className={`mc-alert mc-alert--${tone}`} role={tone === "error" ? "alert" : "status"}>
      {text}
    </p>
  );
}
