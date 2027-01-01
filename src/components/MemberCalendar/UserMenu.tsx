/**
 * Account menu at the right end of the toolbar (PRD 011, R1). Replaces the
 * signed-in bar: the member's name, their Discord link, then the actions.
 * Linking Discord is optional, so members can change accounts or unlink
 * (PRD 024, R1.3).
 */
import { useEffect, useRef, useState } from "react";
import { FaChevronDown, FaDiscord, FaRegUser } from "react-icons/fa6";
import { ATTENDANCE_PATH } from "../../lib/member-calendar/attendance";
import { BIRTHDAYS_PATH, profileUrl } from "../../lib/member-calendar/profile";
import type { DiscordLinkState } from "../../lib/member-calendar/types";
import {
  calendarBoardNotice,
  UPDATING_CALENDAR,
  updateCalendarNotice,
  type Notice,
} from "../../lib/member-calendar/update-calendar";
import { discordLinkUrl, unlinkDiscord, updateDiscordCalendar, updateMyCalendar } from "./api";

const LATE_CHANGES_CSV = "/api/calendar/late-changes.csv";

/** The page-header slot member pages render this menu into. */
export const USER_MENU_SLOT_ID = "member-calendar-user-menu";

interface Props {
  name: string;
  isOrganizer: boolean;
  /** Officers: show "Update Discord Calendar" (PRD 016, R4.1). */
  calendarBoard: boolean;
  discord: DiscordLinkState;
  /** Progress and results of "Update My Calendar" (PRD 012, R4). */
  onNotice: (notice: Notice | null) => void;
  onSignOut: () => void;
}

export default function UserMenu({
  name,
  isOrganizer,
  calendarBoard,
  discord,
  onNotice,
  onSignOut,
}: Props) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [updating, setUpdating] = useState(false);
  const [updatingBoard, setUpdatingBoard] = useState(false);
  const [unlinking, setUnlinking] = useState(false);

  // Close on an outside click, or on Esc with focus back on the icon (R1.5).
  useEffect(() => {
    const details = detailsRef.current;
    if (!details) return;
    const onDocClick = (e: MouseEvent) => {
      if (details.open && !details.contains(e.target as Node)) details.open = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && details.open) {
        details.open = false;
        details.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  const close = () => {
    if (detailsRef.current) detailsRef.current.open = false;
  };

  // It can take a while, so the menu closes and the page shows progress.
  const handleUpdateCalendar = async () => {
    close();
    setUpdating(true);
    onNotice({ tone: "ok", text: UPDATING_CALENDAR });
    try {
      onNotice(updateCalendarNotice(await updateMyCalendar()));
    } catch (e) {
      onNotice({
        tone: "error",
        text: e instanceof Error ? e.message : "Couldn't update your calendar. Try again later.",
      });
    } finally {
      setUpdating(false);
    }
  };

  // Reloads, so the whole page (and a profile's new address) reflects it.
  const handleUnlink = async () => {
    close();
    setUnlinking(true);
    try {
      const { slug } = await unlinkDiscord();
      const onProfile = window.location.pathname.startsWith("/members/u/");
      const next = new URL(window.location.href);
      if (onProfile && slug) next.pathname = profileUrl(slug);
      next.searchParams.set("discord", "unlinked");
      window.location.assign(next.toString());
    } catch (e) {
      setUnlinking(false);
      onNotice({
        tone: "error",
        text: e instanceof Error ? e.message : "Couldn't unlink Discord. Please try again.",
      });
    }
  };

  const handleUpdateBoard = async () => {
    close();
    setUpdatingBoard(true);
    onNotice({ tone: "ok", text: "Updating the Discord event calendar…" });
    try {
      onNotice(calendarBoardNotice(await updateDiscordCalendar()));
    } catch (e) {
      onNotice({
        tone: "error",
        text: e instanceof Error ? e.message : "Couldn't update the Discord calendar.",
      });
    } finally {
      setUpdatingBoard(false);
    }
  };

  return (
    <details ref={detailsRef} className="mc-togglebar mc-menu mc-user">
      <summary className="mc-togglebar__btn" title="Account" aria-label={`Account menu, ${name}`}>
        <FaRegUser aria-hidden="true" />
        <FaChevronDown aria-hidden="true" className="mc-menu__chevron" />
      </summary>
      <div className="mc-user__panel">
        <p className="mc-user__name">{name}</p>
        {discord.enabled &&
          (discord.username ? (
            <p className="mc-user__discord">
              <FaDiscord aria-hidden="true" />
              <span className="mc-user__discord-name">
                <span className="sr-only">Discord: </span>
                {discord.username}
              </span>
            </p>
          ) : (
            <a className="mc-user__item mc-user__discord" href={discordLinkUrl()}>
              <FaDiscord aria-hidden="true" /> Link Discord
            </a>
          ))}
        <hr className="mc-user__sep" />
        <a className="mc-user__item" href={profileUrl("me")}>
          My Profile
        </a>
        <button
          type="button"
          className="mc-user__item"
          onClick={handleUpdateCalendar}
          disabled={updating}
          title="Send Google Calendar invitations for your upcoming Yes and Maybe RSVPs"
        >
          {updating ? "Updating My Calendar…" : "Update My Calendar"}
        </button>
        {discord.enabled && discord.username && (
          <a
            className="mc-user__item"
            href={discordLinkUrl()}
            title="Link a different Discord account in place of this one"
          >
            Change Discord Account
          </a>
        )}
        {discord.enabled && discord.username && (
          <button
            type="button"
            className="mc-user__item"
            onClick={handleUnlink}
            disabled={unlinking}
            title="Stop using Discord with the member area. You can link again any time."
          >
            {unlinking ? "Unlinking Discord…" : "Unlink Discord"}
          </button>
        )}
        {isOrganizer && (
          <a className="mc-user__item" href={LATE_CHANGES_CSV} download onClick={close}>
            Export Late Changes
          </a>
        )}
        {isOrganizer && (
          <a className="mc-user__item" href={BIRTHDAYS_PATH}>
            Birthday List
          </a>
        )}
        {isOrganizer && (
          <a className="mc-user__item" href={ATTENDANCE_PATH}>
            Attendance Review
          </a>
        )}
        {isOrganizer && calendarBoard && (
          <button
            type="button"
            className="mc-user__item"
            onClick={handleUpdateBoard}
            disabled={updatingBoard}
            title="Post or refresh the upcoming-events lists in Discord's #events-calendar"
          >
            {updatingBoard ? "Updating Discord Calendar…" : "Update Discord Calendar"}
          </button>
        )}
        <button
          type="button"
          className="mc-user__item"
          onClick={() => {
            close();
            onSignOut();
          }}
        >
          Sign out
        </button>
      </div>
    </details>
  );
}
