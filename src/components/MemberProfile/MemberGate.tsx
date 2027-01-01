/**
 * The member area's sign-in gate for pages other than the calendar (PRD 024):
 * Google sign-in, membership, and the Discord link (R1). Renders its children
 * only for a signed-in member with Discord linked, and gives them a handler
 * for API errors that end the session. Like the calendar, it renders the
 * account menu into the page header's slot, if the page has one.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { SessionState } from "../../lib/member-calendar/types";
import type { Notice } from "../../lib/member-calendar/update-calendar";
import {
  ApiRequestError,
  getSession,
  isDiscordRequired,
  signIn,
  signOut,
} from "../MemberCalendar/api";
import DiscordRequiredPanel from "../MemberCalendar/DiscordRequiredPanel";
import { DISCORD_STATUS_MESSAGES, takeDiscordStatus } from "../MemberCalendar/discord-status";
import { forgetGoogleAccount } from "../MemberCalendar/google-identity";
import NotMemberPanel from "../MemberCalendar/NotMemberPanel";
import SignInPanel from "../MemberCalendar/SignInPanel";
import UserMenu, { USER_MENU_SLOT_ID } from "../MemberCalendar/UserMenu";
import "../MemberCalendar/MemberCalendar.css";
import "./MemberProfile.css";

export type MemberSession = Extract<SessionState, { state: "member" }>;

export interface MemberGateContext {
  session: MemberSession;
  /** Handles a 401/403 or `discord_required`; true when it did. */
  onAuthError: (error: unknown) => boolean;
}

export function ErrorPanel({ message }: { message: string }) {
  return (
    <div className="mc-panel" role="alert">
      <p className="mc-alert mc-alert--error">{message}</p>
      <button type="button" className="mc-btn" onClick={() => window.location.reload()}>
        Try again
      </button>
    </div>
  );
}

export function LoadingPanel() {
  return (
    <div className="mc-panel" aria-busy="true">
      <p className="mc-panel__text">Loading…</p>
    </div>
  );
}

export default function MemberGate({
  intro,
  children,
}: {
  intro: string;
  children: (context: MemberGateContext) => ReactNode;
}) {
  const [session, setSession] = useState<SessionState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [discordStatus] = useState(takeDiscordStatus);
  const [notice, setNotice] = useState<Notice | null>(null);
  // client:only island, so the header slot already exists in the document.
  const [userMenuSlot] = useState(() => document.getElementById(USER_MENU_SLOT_ID));

  useEffect(() => {
    getSession()
      .then(setSession)
      .catch((e: Error) => setLoadError(e.message));
  }, []);

  const toSignedOut = useCallback((message?: string) => {
    forgetGoogleAccount();
    if (message) setSignInError(message);
    setSession((s) => ({ state: "signed-out", clientId: s?.clientId ?? null }));
  }, []);

  const onAuthError = useCallback(
    (error: unknown) => {
      if (isDiscordRequired(error)) {
        setSession((s) =>
          s?.state === "member" ? { ...s, discord: { ...s.discord, username: null } } : s,
        );
        return true;
      }
      if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) {
        toSignedOut(error.message);
        return true;
      }
      return false;
    },
    [toSignedOut],
  );

  const handleCredential = useCallback(async (credential: string) => {
    setBusy(true);
    setSignInError(null);
    try {
      setSession(await signIn(credential));
    } catch (e) {
      setSignInError(e instanceof Error ? e.message : "Sign-in failed. Please try again.");
    } finally {
      setBusy(false);
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    try {
      await signOut();
    } finally {
      toSignedOut();
    }
  }, [toSignedOut]);

  if (loadError) return <ErrorPanel message={loadError} />;
  if (!session) return <LoadingPanel />;
  if (session.state === "signed-out") {
    return (
      <SignInPanel
        clientId={session.clientId}
        onCredential={handleCredential}
        busy={busy}
        error={signInError}
        intro={intro}
      />
    );
  }
  if (session.state === "not-member") {
    return (
      <NotMemberPanel
        email={session.email}
        request={session.request}
        onSwitchAccount={handleSignOut}
      />
    );
  }
  if (session.discord.enabled && !session.discord.username) {
    return (
      <DiscordRequiredPanel
        notice={discordStatus ? DISCORD_STATUS_MESSAGES[discordStatus] : null}
        onSignOut={handleSignOut}
      />
    );
  }
  return (
    <>
      {userMenuSlot &&
        createPortal(
          <UserMenu
            name={session.user.name}
            isOrganizer={session.user.isOrganizer}
            calendarBoard={session.calendarBoard ?? false}
            discord={session.discord}
            onNotice={setNotice}
            onSignOut={handleSignOut}
          />,
          userMenuSlot,
        )}
      {notice && (
        <p
          className={`mc-alert mc-alert--${notice.tone}`}
          role={notice.tone === "error" ? "alert" : "status"}
        >
          {notice.text}
        </p>
      )}
      {children({ session, onAuthError })}
    </>
  );
}
