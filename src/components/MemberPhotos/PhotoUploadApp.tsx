/**
 * Event photo upload page island (PRD 021, R1, R6.5). Same sign-in as the
 * member calendar, and the same account menu in the page header; the page
 * only works with an event ID in the URL.
 *
 * With `&attendance=1` (PRD 024, R7.5) the upload also marks the member's
 * attendance, when they can mark that event.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { CalendarEvent, SessionState } from "../../lib/member-calendar/types";
import { INELIGIBLE_MESSAGES, type IneligibleReason } from "../../lib/member-calendar/attendance";
import { photosOpen, type PhotoUploadsResponse } from "../../lib/member-calendar/photos";
import {
  ApiRequestError,
  fetchEvent,
  fetchMyAttendance,
  fetchPhotoUploads,
  getSession,
  isDiscordRequired,
  signIn,
  signOut,
} from "../MemberCalendar/api";
import DiscordRequiredPanel from "../MemberCalendar/DiscordRequiredPanel";
import HeaderUserMenu from "../MemberCalendar/HeaderUserMenu";
import { DISCORD_STATUS_MESSAGES, takeDiscordStatus } from "../MemberCalendar/discord-status";
import { formatEventWhen } from "../MemberCalendar/format";
import { forgetGoogleAccount } from "../MemberCalendar/google-identity";
import NotMemberPanel from "../MemberCalendar/NotMemberPanel";
import SignInPanel from "../MemberCalendar/SignInPanel";
import PhotoUploader from "./PhotoUploader";
import UploadLog from "./UploadLog";
import "../MemberCalendar/MemberCalendar.css";
import "./MemberPhotos.css";

type EventState = { kind: "loading" } | { kind: "missing" } | { kind: "ok"; event: CalendarEvent };
type AttendanceState =
  | { kind: "off" }
  | { kind: "loading" }
  | { kind: "eligible" }
  | { kind: "ineligible"; reason: IneligibleReason }
  | { kind: "error"; message: string };

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mc-panel">
      <h2 className="mc-panel__title">{title}</h2>
      {children}
    </div>
  );
}

const backToCalendar = (eventId?: string) =>
  eventId ? `/members/calendar?${new URLSearchParams({ event: eventId })}` : "/members/calendar";

export default function PhotoUploadApp() {
  const [eventId] = useState(
    () => new URLSearchParams(window.location.search).get("event")?.trim() ?? "",
  );
  const [attendanceMode] = useState(
    () => new URLSearchParams(window.location.search).get("attendance") === "1",
  );
  const [attendance, setAttendance] = useState<AttendanceState>({ kind: "off" });
  const [session, setSession] = useState<SessionState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [eventState, setEventState] = useState<EventState>({ kind: "loading" });
  const [uploads, setUploads] = useState<PhotoUploadsResponse | null>(null);
  const [discordStatus] = useState(takeDiscordStatus);

  // Loaded even without an event, for the account menu.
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

  const handleAuthError = useCallback(
    (error: unknown) => {
      // Discord link removed meanwhile: ask for one (PRD 024, R1.1).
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

  const needsDiscord =
    session?.state === "member" && session.discord.enabled && !session.discord.username;
  const isMember = session?.state === "member" && !needsDiscord;

  const loadUploads = useCallback(() => {
    fetchPhotoUploads(eventId)
      .then(setUploads)
      .catch((e) => {
        if (!handleAuthError(e)) console.error("[photos] upload log", e);
      });
  }, [eventId, handleAuthError]);

  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadOlderUploads = useCallback(() => {
    const before = uploads?.nextBefore;
    if (!before) return;
    setLoadingOlder(true);
    fetchPhotoUploads(eventId, before)
      .then((older) =>
        setUploads((current) =>
          current
            ? {
                ...current,
                entries: [...(current.entries ?? []), ...(older.entries ?? [])],
                nextBefore: older.nextBefore ?? null,
              }
            : older,
        ),
      )
      .catch((e) => {
        if (!handleAuthError(e)) console.error("[photos] older uploads", e);
      })
      .finally(() => setLoadingOlder(false));
  }, [eventId, uploads?.nextBefore, handleAuthError]);

  useEffect(() => {
    if (!isMember || !eventId) return;
    setEventState({ kind: "loading" });
    fetchEvent(eventId)
      .then((event) => setEventState(event ? { kind: "ok", event } : { kind: "missing" }))
      .catch((e) => {
        if (!handleAuthError(e)) setLoadError(e instanceof Error ? e.message : String(e));
      });
    loadUploads();
  }, [isMember, eventId, handleAuthError, loadUploads]);

  // R7.5: checked up front, so a member who can't mark it knows before uploading.
  const photosOn = session?.state === "member" && Boolean(session.photos);
  useEffect(() => {
    if (!isMember || !eventId || !attendanceMode || !photosOn) return;
    setAttendance({ kind: "loading" });
    fetchMyAttendance(eventId)
      .then(({ event }) =>
        setAttendance(
          !event || event.eligible
            ? { kind: "eligible" }
            : { kind: "ineligible", reason: event.reason },
        ),
      )
      .catch((e) => {
        if (!handleAuthError(e)) {
          setAttendance({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        }
      });
  }, [isMember, eventId, attendanceMode, photosOn, handleAuthError]);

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

  // R1.1: no event, no page; a signed-in member still gets the account menu.
  if (!eventId) {
    return (
      <>
        {isMember && <HeaderUserMenu session={session} onSignOut={handleSignOut} />}
        <Panel title="Event not found">
          <p className="mc-panel__text">
            Open an event in the member calendar and choose <strong>Upload photos</strong>.
          </p>
          <a className="mc-btn" href={backToCalendar()}>
            Go to the member calendar
          </a>
        </Panel>
      </>
    );
  }

  if (loadError) {
    return (
      <div className="mc-panel" role="alert">
        <p className="mc-alert mc-alert--error">{loadError}</p>
        <button type="button" className="mc-btn" onClick={() => window.location.reload()}>
          Try again
        </button>
      </div>
    );
  }

  if (!session || (isMember && eventState.kind === "loading")) {
    return (
      <div className="mc-panel" aria-busy="true">
        <p className="mc-panel__text">Loading…</p>
      </div>
    );
  }

  // R1.2: signing in here keeps the URL, so the member stays on this event.
  if (session.state === "signed-out") {
    return (
      <SignInPanel
        clientId={session.clientId}
        onCredential={handleCredential}
        busy={busy}
        error={signInError}
        intro="Members can upload their photos from GBVA events to the club album."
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

  // Discord is required before uploads (PRD 024, R1.1).
  if (needsDiscord) {
    return (
      <DiscordRequiredPanel
        notice={discordStatus ? DISCORD_STATUS_MESSAGES[discordStatus] : null}
        onSignOut={handleSignOut}
      />
    );
  }

  const menu = <HeaderUserMenu session={session} onSignOut={handleSignOut} />;

  if (eventState.kind === "missing") {
    return (
      <>
        {menu}
        <Panel title="Event not found">
          <p className="mc-panel__text">This event doesn't exist, or it was cancelled.</p>
          <a className="mc-btn" href={backToCalendar()}>
            Go to the member calendar
          </a>
        </Panel>
      </>
    );
  }
  if (eventState.kind !== "ok") return null;
  const { event } = eventState;
  const total = uploads?.total ?? 0;

  let body: ReactNode;
  if (!session.photos) {
    body = <p className="mc-alert mc-alert--warn">Photo uploads aren't set up yet.</p>;
  } else if (!photosOpen(event.start)) {
    body = <p className="mc-alert mc-alert--warn">Photos open when the event starts.</p>;
  } else if (attendance.kind === "loading") {
    body = <p className="mc-panel__text">Loading…</p>;
  } else {
    const marking = attendance.kind === "eligible";
    body = (
      <>
        {marking && (
          <div className="mc-alert mc-alert--ok mp-attendance" role="note">
            <p>
              <strong>Mark your attendance</strong> by uploading at least one photo from this event.
              A selfie at the event, or any photo you took there, is best.
            </p>
            <p>
              Your photos go to the shared club album, where everyone with access to the album can
              see them. Only an officer can remove them.
            </p>
          </div>
        )}
        {attendance.kind === "ineligible" && (
          <p className="mc-alert mc-alert--warn">
            {INELIGIBLE_MESSAGES[attendance.reason]} You can still upload photos.
          </p>
        )}
        {attendance.kind === "error" && (
          <p className="mc-alert mc-alert--warn">
            Attendance can&rsquo;t be marked right now ({attendance.message}). You can still upload
            photos.
          </p>
        )}
        <PhotoUploader
          eventId={event.id}
          attendance={marking}
          albumUrl={uploads?.albumUrl ?? null}
          onAuthError={handleAuthError}
          onAdded={(newTotal) => {
            setUploads((u) => (u ? { ...u, total: newTotal } : u));
            if (session.user.isOrganizer) loadUploads();
          }}
        />
      </>
    );
  }

  return (
    <div className="mc-root mp-root">
      {menu}
      <header className="mp-event">
        <p className="mp-event__eyebrow">Upload photos for</p>
        <h2 className="mp-event__title">{event.title}</h2>
        <p className="mp-event__when">{formatEventWhen(event)}</p>
        <p className="mp-event__meta">
          {total > 0
            ? `${total} ${total === 1 ? "photo" : "photos"} uploaded so far.`
            : "No photos uploaded yet."}{" "}
          <a href={backToCalendar(event.id)}>Back to the event</a>
          {uploads?.albumUrl && (
            <>
              {" · "}
              <a href={uploads.albumUrl} target="_blank" rel="noopener noreferrer">
                View the album<span className="sr-only"> (opens in new tab)</span>
              </a>
            </>
          )}
        </p>
      </header>
      {body}
      {session.user.isOrganizer && uploads?.entries && (
        <UploadLog
          entries={uploads.entries}
          hasOlder={Boolean(uploads.nextBefore)}
          loadingOlder={loadingOlder}
          onShowOlder={loadOlderUploads}
        />
      )}
    </div>
  );
}
