/**
 * The account menu for member pages other than the calendar: rendered into
 * the page header's slot (USER_MENU_SLOT_ID), if the page has one, with
 * Update My Calendar's progress shown where this component is placed.
 */
import { useState } from "react";
import { createPortal } from "react-dom";
import type { SessionState } from "../../lib/member-calendar/types";
import type { Notice } from "../../lib/member-calendar/update-calendar";
import UserMenu, { USER_MENU_SLOT_ID } from "./UserMenu";

type MemberSession = Extract<SessionState, { state: "member" }>;

export default function HeaderUserMenu({
  session,
  onSignOut,
}: {
  session: MemberSession;
  onSignOut: () => void;
}) {
  const [notice, setNotice] = useState<Notice | null>(null);
  // client:only islands, so the header slot already exists in the document.
  const [slot] = useState(() => document.getElementById(USER_MENU_SLOT_ID));

  return (
    <>
      {slot &&
        createPortal(
          <UserMenu
            name={session.user.name}
            isOrganizer={session.user.isOrganizer}
            calendarBoard={session.calendarBoard ?? false}
            discord={session.discord}
            onNotice={setNotice}
            onSignOut={onSignOut}
          />,
          slot,
        )}
      {notice && (
        <p
          className={`mc-alert mc-alert--${notice.tone}`}
          role={notice.tone === "error" ? "alert" : "status"}
        >
          {notice.text}
        </p>
      )}
    </>
  );
}
