/**
 * Member profile island (PRD 024, R10). Same sign-in as the member calendar.
 * Shows any member's profile; the member's own has Edit, for the display name
 * (R4) and the address (R3). The birthday joins the form in phase 4.
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { FaDiscord } from "react-icons/fa6";
import {
  DISPLAY_NAME_MAX,
  DISPLAY_NAME_PROBLEMS,
  displayNameProblem,
  normalizeDisplayName,
  normalizeSlug,
  profileUrl,
  SLUG_MAX,
  SLUG_PROBLEMS,
  slugProblem,
  type ProfileUpdateRequest,
  type ProfileView,
} from "../../lib/member-calendar/profile";
import type { SessionState } from "../../lib/member-calendar/types";
import {
  ApiRequestError,
  fetchProfile,
  getSession,
  isDiscordRequired,
  saveProfile,
  signIn,
  signOut,
} from "../MemberCalendar/api";
import DiscordRequiredPanel from "../MemberCalendar/DiscordRequiredPanel";
import { DISCORD_STATUS_MESSAGES, takeDiscordStatus } from "../MemberCalendar/discord-status";
import { forgetGoogleAccount } from "../MemberCalendar/google-identity";
import NotMemberPanel from "../MemberCalendar/NotMemberPanel";
import SignInPanel from "../MemberCalendar/SignInPanel";
import "../MemberCalendar/MemberCalendar.css";
import "./MemberProfile.css";

type ProfileState =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "error"; message: string }
  | { kind: "ok"; profile: ProfileView };

const dateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "long",
  month: "long",
  day: "numeric",
});

function allowanceText(profile: ProfileView): string | null {
  const allowance = profile.allowance;
  if (!allowance) return null;
  if (allowance.reopensAt) {
    return `You've used your 3 changes. You can change your profile again on ${dateFormat.format(new Date(allowance.reopensAt))}.`;
  }
  return `${allowance.remaining} of 3 changes left. After the third, changes reopen 7 days later.`;
}

export default function ProfileApp({ slug }: { slug: string }) {
  const [session, setSession] = useState<SessionState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<ProfileState>({ kind: "loading" });
  const [discordStatus] = useState(takeDiscordStatus);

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

  useEffect(() => {
    if (!isMember) return;
    setState({ kind: "loading" });
    fetchProfile(slug)
      .then(({ profile }) => {
        setState({ kind: "ok", profile });
        // /members/u/me shows the member's real address (R3.1).
        if (profile.slug !== slug) {
          window.history.replaceState(window.history.state, "", profileUrl(profile.slug));
        }
      })
      .catch((e) => {
        if (handleAuthError(e)) return;
        if (e instanceof ApiRequestError && e.status === 404) setState({ kind: "missing" });
        else setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      });
  }, [isMember, slug, handleAuthError]);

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
  if (!session || (isMember && state.kind === "loading")) {
    return (
      <div className="mc-panel" aria-busy="true">
        <p className="mc-panel__text">Loading…</p>
      </div>
    );
  }
  if (session.state === "signed-out") {
    return (
      <SignInPanel
        clientId={session.clientId}
        onCredential={handleCredential}
        busy={busy}
        error={signInError}
        intro="Member profiles are for signed-in members."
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
  if (needsDiscord) {
    return (
      <DiscordRequiredPanel
        notice={discordStatus ? DISCORD_STATUS_MESSAGES[discordStatus] : null}
        onSignOut={handleSignOut}
      />
    );
  }
  if (state.kind === "missing") {
    // Never hints at whether the address used to exist (R3.7).
    return (
      <div className="mc-panel">
        <h2 className="mc-panel__title">No member at this address</h2>
        <p className="mc-panel__actions">
          <a className="mc-btn" href={profileUrl("me")}>
            Go to your profile
          </a>
          <a className="mc-btn mc-btn--ghost" href="/members/calendar">
            Member calendar
          </a>
        </p>
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="mc-panel" role="alert">
        <p className="mc-alert mc-alert--error">{state.message}</p>
        <button type="button" className="mc-btn" onClick={() => window.location.reload()}>
          Try again
        </button>
      </div>
    );
  }
  if (state.kind !== "ok") return null;

  return (
    <ProfileCard
      profile={state.profile}
      onSaved={(profile) => {
        setState({ kind: "ok", profile });
        window.history.replaceState(window.history.state, "", profileUrl(profile.slug));
      }}
      onAuthError={handleAuthError}
    />
  );
}

function ProfileCard({
  profile,
  onSaved,
  onAuthError,
}: {
  profile: ProfileView;
  onSaved: (profile: ProfileView) => void;
  onAuthError: (error: unknown) => boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const address = `${window.location.origin}${profileUrl(profile.slug)}`;

  return (
    <article className="mc-panel mpr-card" aria-labelledby="mpr-name">
      <h2 id="mpr-name" className="mpr-name">
        {profile.name}
      </h2>
      {profile.discordUsername && (
        <p className="mpr-discord">
          <FaDiscord aria-hidden="true" />
          <span className="sr-only">Discord: </span>
          {profile.discordUsername}
        </p>
      )}
      <dl className="mpr-facts">
        <dt>Profile address</dt>
        <dd>
          <a href={profileUrl(profile.slug)}>{address}</a>
        </dd>
      </dl>

      {saved && !editing && (
        <p className="mc-alert mc-alert--ok" role="status">
          Profile saved.
        </p>
      )}

      {profile.own &&
        (editing ? (
          <ProfileForm
            profile={profile}
            onCancel={() => setEditing(false)}
            onSaved={(next) => {
              setEditing(false);
              setSaved(true);
              onSaved(next);
            }}
            onAuthError={onAuthError}
          />
        ) : (
          <p className="mc-panel__actions">
            <button
              type="button"
              className="mc-btn mc-btn--primary"
              onClick={() => {
                setSaved(false);
                setEditing(true);
              }}
            >
              Edit
            </button>
            <a className="mc-btn mc-btn--ghost" href="/members/calendar">
              Member calendar
            </a>
          </p>
        ))}
      {!profile.own && (
        <p className="mc-panel__actions">
          <a className="mc-btn mc-btn--ghost" href="/members/calendar">
            Member calendar
          </a>
        </p>
      )}
    </article>
  );
}

function ProfileForm({
  profile,
  onCancel,
  onSaved,
  onAuthError,
}: {
  profile: ProfileView;
  onCancel: () => void;
  onSaved: (profile: ProfileView) => void;
  onAuthError: (error: unknown) => boolean;
}) {
  const [name, setName] = useState(profile.displayName ?? "");
  const [slug, setSlug] = useState(profile.customSlug ? profile.slug : "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const locked = Boolean(profile.allowance?.reopensAt);
  const allowance = allowanceText(profile);

  // Checked the way the server does (R3.5, R4.1); empty means "use the default".
  const normalizedName = normalizeDisplayName(name);
  const nameProblem = normalizedName ? displayNameProblem(normalizedName) : null;
  const normalizedSlug = normalizeSlug(slug);
  const slugError = normalizedSlug ? slugProblem(normalizedSlug) : null;

  // Only fields that changed are sent, so an untouched field never counts.
  const update: ProfileUpdateRequest = {};
  if ((normalizedName || null) !== (profile.displayName ?? null)) {
    update.displayName = normalizedName || null;
  }
  const currentSlug = profile.customSlug ? profile.slug : null;
  if ((normalizedSlug || null) !== currentSlug) update.slug = normalizedSlug || null;
  const dirty = Object.keys(update).length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (nameProblem || slugError || !dirty) return;
    setSaving(true);
    setError(null);
    try {
      const { profile: updated } = await saveProfile(update);
      onSaved(updated);
    } catch (err) {
      if (!onAuthError(err)) {
        setError(err instanceof Error ? err.message : "Couldn't save. Try again.");
      }
    } finally {
      setSaving(false);
    }
  }

  const disabled = locked || saving;
  return (
    <form className="mpr-form" onSubmit={submit} noValidate>
      {allowance && (
        <p className={`mc-alert mc-alert--${locked ? "warn" : "ok"}`} role="status">
          {allowance}
        </p>
      )}

      <label className="mpr-label" htmlFor="mpr-name-input">
        Display name
      </label>
      <input
        id="mpr-name-input"
        className="mpr-input mpr-input--boxed"
        type="text"
        value={name}
        maxLength={DISPLAY_NAME_MAX + 10}
        autoComplete="nickname"
        placeholder={profile.googleName || "Your name"}
        aria-describedby={`mpr-name-help${nameProblem ? " mpr-name-error" : ""}`}
        aria-invalid={Boolean(nameProblem)}
        disabled={disabled}
        onChange={(e) => setName(e.target.value)}
      />
      <p id="mpr-name-help" className="mpr-help">
        Used everywhere on the site: RSVPs, guest lists and photo uploads. Leave it empty to use
        your Google name{profile.googleName ? ` (${profile.googleName})` : ""}. Two members can't
        use the same name.
      </p>
      {nameProblem && (
        <p id="mpr-name-error" className="mc-alert mc-alert--error" role="alert">
          {DISPLAY_NAME_PROBLEMS[nameProblem]}
        </p>
      )}

      <label className="mpr-label" htmlFor="mpr-slug">
        Profile address
      </label>
      <div className="mpr-slug">
        <span className="mpr-slug__prefix" aria-hidden="true">
          /members/u/
        </span>
        <input
          id="mpr-slug"
          className="mpr-input"
          type="text"
          value={slug}
          maxLength={SLUG_MAX}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder={profile.discordUsername ?? profile.slug}
          aria-describedby={`mpr-slug-help${slugError ? " mpr-slug-error" : ""}`}
          aria-invalid={Boolean(slugError)}
          disabled={disabled}
          onChange={(e) => setSlug(e.target.value)}
        />
      </div>
      <p id="mpr-slug-help" className="mpr-help">
        Leave it empty to use your Discord username. Letters, numbers, hyphens, underscores and
        periods.
      </p>
      {slugError && (
        <p id="mpr-slug-error" className="mc-alert mc-alert--error" role="alert">
          {SLUG_PROBLEMS[slugError]}
        </p>
      )}

      {error && (
        <p className="mc-alert mc-alert--error" role="alert">
          {error}
        </p>
      )}
      <p className="mc-panel__actions">
        <button
          type="submit"
          className="mc-btn mc-btn--primary"
          disabled={disabled || !dirty || Boolean(nameProblem || slugError)}
        >
          {saving ? "Saving…" : "Save"}
        </button>
        <button type="button" className="mc-btn mc-btn--ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
      </p>
    </form>
  );
}
