/**
 * Member profile island (PRD 024, R10). Same sign-in as the member calendar.
 * Shows any member's profile; the member's own has Edit, for the display name
 * (R4), the address (R3) and the birthday (R5).
 */
import { useEffect, useState, type FormEvent } from "react";
import { FaDiscord } from "react-icons/fa6";
import {
  BIRTH_YEAR_MIN,
  BIRTHDAY_PROBLEMS,
  birthdayProblem,
  birthdayValue,
  DAYS_IN_MONTH,
  DISPLAY_NAME_MAX,
  DISPLAY_NAME_PROBLEMS,
  displayNameProblem,
  formatBirthday,
  MONTH_NAMES,
  normalizeDisplayName,
  normalizeSlug,
  profileUrl,
  SLUG_MAX,
  SLUG_PROBLEMS,
  slugProblem,
  type Birthday,
  type ProfileUpdateRequest,
  type ProfileView,
} from "../../lib/member-calendar/profile";
import {
  ATTENDANCE_DAYS,
  attendanceUploadUrl,
  type AttendableEvent,
} from "../../lib/member-calendar/attendance";
import {
  ApiRequestError,
  discordLinkUrl,
  fetchMyAttendance,
  fetchProfile,
  saveProfile,
} from "../MemberCalendar/api";
import MemberGate, { ErrorPanel, LoadingPanel } from "./MemberGate";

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
  return (
    <MemberGate intro="Member profiles are for signed-in members.">
      {({ session, onAuthError }) => (
        <ProfileLoader
          slug={slug}
          photos={Boolean(session.photos)}
          discordLinking={session.discord.enabled}
          onAuthError={onAuthError}
        />
      )}
    </MemberGate>
  );
}

function ProfileLoader({
  slug,
  photos,
  discordLinking,
  onAuthError,
}: {
  slug: string;
  photos: boolean;
  discordLinking: boolean;
  onAuthError: (error: unknown) => boolean;
}) {
  const [state, setState] = useState<ProfileState>({ kind: "loading" });

  useEffect(() => {
    fetchProfile(slug)
      .then(({ profile }) => {
        setState({ kind: "ok", profile });
        // /members/u/me shows the member's real address (R3.1).
        if (profile.slug !== slug) {
          window.history.replaceState(window.history.state, "", profileUrl(profile.slug));
        }
      })
      .catch((e) => {
        if (onAuthError(e)) return;
        if (e instanceof ApiRequestError && e.status === 404) setState({ kind: "missing" });
        else setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      });
  }, [slug, onAuthError]);

  if (state.kind === "loading") return <LoadingPanel />;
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
  if (state.kind === "error") return <ErrorPanel message={state.message} />;

  return (
    <ProfileCard
      profile={state.profile}
      photos={photos}
      discordLinking={discordLinking}
      onSaved={(profile) => {
        setState({ kind: "ok", profile });
        window.history.replaceState(window.history.state, "", profileUrl(profile.slug));
      }}
      onAuthError={onAuthError}
    />
  );
}

function ProfileCard({
  profile,
  photos,
  discordLinking,
  onSaved,
  onAuthError,
}: {
  profile: ProfileView;
  /** Photo uploads are set up, so attendance can be marked (R7.9). */
  photos: boolean;
  /** Discord linking is set up, so a member without a link can link here (R1). */
  discordLinking: boolean;
  onSaved: (profile: ProfileView) => void;
  onAuthError: (error: unknown) => boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const address = `${window.location.origin}${profileUrl(profile.slug)}`;

  return (
    <article className="mc-panel mpr-card" aria-labelledby="mpr-name">
      {/* The Discord name sits beside the heading, not in it, so the heading is just the name. */}
      <div className="mpr-heading">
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
        {/* Linking is optional (R1): the member's own profile offers it. */}
        {!profile.discordUsername && profile.own && discordLinking && (
          <a className="mpr-discord" href={discordLinkUrl()}>
            <FaDiscord aria-hidden="true" />
            Link Discord
          </a>
        )}
      </div>
      <dl className="mpr-facts">
        <dt>Profile address</dt>
        <dd>
          <a href={profileUrl(profile.slug)}>{address}</a>
        </dd>
        {profile.birthday && (
          <>
            <dt>Birthday</dt>
            <dd>{formatBirthday(profile.birthday)}</dd>
          </>
        )}
        {profile.attended !== null && (
          <>
            <dt>Events attended</dt>
            <dd>{profile.attended}</dd>
          </>
        )}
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
      {profile.own && photos && !editing && <MarkAttendance onAuthError={onAuthError} />}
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
  const [month, setMonth] = useState(profile.birthday ? String(profile.birthday.month) : "");
  const [day, setDay] = useState(profile.birthday ? String(profile.birthday.day) : "");
  const [year, setYear] = useState(profile.birthday?.year ? String(profile.birthday.year) : "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const locked = Boolean(profile.allowance?.reopensAt);
  const allowance = allowanceText(profile);

  // Checked the way the server does (R3.5, R4.1); empty means "use the default".
  const normalizedName = normalizeDisplayName(name);
  const nameProblem = normalizedName ? displayNameProblem(normalizedName) : null;
  const normalizedSlug = normalizeSlug(slug);
  const slugError = normalizedSlug ? slugProblem(normalizedSlug) : null;
  // No month: no birthday (the day and year are ignored).
  const yearText = year.trim();
  const birthday: Birthday | null = month
    ? { month: Number(month), day: Number(day), year: yearText ? Number(yearText) : null }
    : null;
  const birthdayError = birthday ? birthdayProblem(birthday) : null;
  const daysInMonth = month ? DAYS_IN_MONTH[Number(month) - 1] : 31;

  // Only fields that changed are sent, so an untouched field never counts.
  const update: ProfileUpdateRequest = {};
  if ((normalizedName || null) !== (profile.displayName ?? null)) {
    update.displayName = normalizedName || null;
  }
  const currentSlug = profile.customSlug ? profile.slug : null;
  if ((normalizedSlug || null) !== currentSlug) update.slug = normalizedSlug || null;
  const birthdayKey = (b: Birthday | null) => (b ? birthdayValue(b) : null);
  if (birthdayKey(birthday) !== birthdayKey(profile.birthday)) update.birthday = birthday;
  const dirty = Object.keys(update).length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (nameProblem || slugError || birthdayError || !dirty) return;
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

      <fieldset
        className="mpr-birthday"
        aria-describedby={`mpr-birthday-help${birthdayError ? " mpr-birthday-error" : ""}`}
      >
        <legend className="mpr-label">Birthday</legend>
        <div className="mpr-birthday__fields">
          <label className="mpr-birthday__field">
            <span className="mpr-birthday__label">Month</span>
            <select
              className="mpr-input mpr-input--boxed"
              value={month}
              disabled={disabled}
              aria-invalid={birthdayError === "month"}
              onChange={(e) => setMonth(e.target.value)}
            >
              <option value="">—</option>
              {MONTH_NAMES.map((m, i) => (
                <option key={m} value={i + 1}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label className="mpr-birthday__field">
            <span className="mpr-birthday__label">Day</span>
            <select
              className="mpr-input mpr-input--boxed"
              value={day}
              disabled={disabled}
              aria-invalid={birthdayError === "day"}
              onChange={(e) => setDay(e.target.value)}
            >
              <option value="">—</option>
              {Array.from({ length: daysInMonth }, (_, i) => (
                <option key={i + 1} value={i + 1}>
                  {i + 1}
                </option>
              ))}
            </select>
          </label>
          <label className="mpr-birthday__field">
            <span className="mpr-birthday__label">Year (optional)</span>
            <input
              className="mpr-input mpr-input--boxed mpr-birthday__year"
              type="text"
              inputMode="numeric"
              autoComplete="bday-year"
              maxLength={4}
              placeholder="YYYY"
              value={year}
              disabled={disabled}
              aria-invalid={birthdayError === "year"}
              onChange={(e) => setYear(e.target.value.replace(/\D/g, ""))}
            />
          </label>
        </div>
        <p id="mpr-birthday-help" className="mpr-help">
          Members see the month and day. Only you see the year; officers see the age you turn, for
          birthday shout-outs. Set the month to “—” to remove it.
        </p>
        {birthdayError && (
          <p id="mpr-birthday-error" className="mc-alert mc-alert--error" role="alert">
            {BIRTHDAY_PROBLEMS[birthdayError]}
          </p>
        )}
      </fieldset>

      {error && (
        <p className="mc-alert mc-alert--error" role="alert">
          {error}
        </p>
      )}
      <p className="mc-panel__actions">
        <button
          type="submit"
          className="mc-btn mc-btn--primary"
          disabled={disabled || !dirty || Boolean(nameProblem || slugError || birthdayError)}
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

const eventDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});

/**
 * R7.4: the events the member can mark, newest first. Each opens the upload
 * page in attendance mode; a photo marks it.
 */
function MarkAttendance({ onAuthError }: { onAuthError: (error: unknown) => boolean }) {
  const [events, setEvents] = useState<AttendableEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchMyAttendance()
      .then((r) => setEvents(r.eligible))
      .catch((e) => {
        if (!onAuthError(e)) setError(e instanceof Error ? e.message : String(e));
      });
  }, [onAuthError]);

  return (
    <section className="mpr-attendance" aria-labelledby="mpr-attendance-title">
      <h3 id="mpr-attendance-title" className="mpr-attendance__title">
        Mark attendance
      </h3>
      <p className="mpr-help">
        Events you RSVP&rsquo;d Yes or Maybe to in the last {ATTENDANCE_DAYS} days. Upload a photo
        from the event to mark that you were there.
      </p>
      {error && <p className="mc-alert mc-alert--error">{error}</p>}
      {!events && !error && <p className="mc-panel__text">Loading…</p>}
      {events && events.length === 0 && (
        <p className="mc-panel__text">Nothing to mark right now.</p>
      )}
      {events && events.length > 0 && (
        <ul className="mpr-attendance__list">
          {events.map((e) => (
            <li key={e.eventId} className="mpr-attendance__item">
              <span>
                <strong>{e.title}</strong>
                <span className="mpr-attendance__when">
                  {" "}
                  · {eventDate.format(new Date(e.start))}
                </span>
              </span>
              <a className="mc-btn" href={attendanceUploadUrl(e.eventId)}>
                Mark attendance
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
