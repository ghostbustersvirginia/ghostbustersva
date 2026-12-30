/**
 * The officers' attendance review (PRD 024, R8), at /members/attendance.
 * Officers only: the last 90 days' marks, newest first, filterable by event
 * and member, with the photos that made each mark. Removing a mark asks for
 * an optional reason; the photos stay in the album.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  ATTENDANCE_DAYS,
  REMOVE_REASON_MAX,
  RSVP_STATUS_LABELS,
  type AttendanceMark,
} from "../../lib/member-calendar/attendance";
import { profileUrl } from "../../lib/member-calendar/profile";
import { fetchAttendanceReview, removeAttendanceMark } from "../MemberCalendar/api";
import MemberGate, { ErrorPanel, LoadingPanel } from "./MemberGate";

const REVIEW_CSV = "/api/attendance/review.csv";

export default function AttendanceReviewApp() {
  return (
    <MemberGate intro="The attendance review is for signed-in officers.">
      {({ session, onAuthError }) =>
        session.user.isOrganizer ? (
          <Review onAuthError={onAuthError} />
        ) : (
          <div className="mc-panel">
            <h2 className="mc-panel__title">Officers only</h2>
            <p className="mc-panel__text">The attendance review is for GBVA officers.</p>
            <p className="mc-panel__actions">
              <a className="mc-btn" href="/members/calendar">
                Member calendar
              </a>
            </p>
          </div>
        )
      }
    </MemberGate>
  );
}

const dateTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const date = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  month: "short",
  day: "numeric",
});

function Review({ onAuthError }: { onAuthError: (error: unknown) => boolean }) {
  const [marks, setMarks] = useState<AttendanceMark[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [event, setEvent] = useState("");
  const [member, setMember] = useState("");
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [showRemoved, setShowRemoved] = useState(false);

  useEffect(() => {
    fetchAttendanceReview()
      .then((r) => setMarks(r.marks))
      .catch((e) => {
        if (!onAuthError(e)) setError(e instanceof Error ? e.message : String(e));
      });
  }, [onAuthError]);

  const events = useMemo(() => {
    const byId = new Map<string, string>();
    for (const m of marks ?? []) {
      const when = m.eventStart ? ` (${date.format(new Date(m.eventStart))})` : "";
      byId.set(m.eventId, `${m.eventTitle}${when}`);
    }
    return [...byId.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [marks]);

  if (error) return <ErrorPanel message={error} />;
  if (!marks) return <LoadingPanel />;

  const needle = member.trim().toLowerCase();
  const shown = marks.filter(
    (m) =>
      (showRemoved || !m.removedAt) &&
      (!flaggedOnly || m.flagged) &&
      (!event || m.eventId === event) &&
      (!needle ||
        m.memberName.toLowerCase().includes(needle) ||
        m.memberEmail.toLowerCase().includes(needle)),
  );

  return (
    <div className="mc-panel mpr-card">
      <p className="mpr-help">
        Marks made in the last {ATTENDANCE_DAYS} days, newest first. Removing a mark takes it off
        the member&rsquo;s count. Its photos stay in the album; remove those in Google Photos if
        needed.
      </p>
      <div className="mpr-review__filters">
        <label className="mpr-birthday__field">
          <span className="mpr-birthday__label">Event</span>
          <select
            className="mpr-input mpr-input--boxed"
            value={event}
            onChange={(e) => setEvent(e.target.value)}
          >
            <option value="">All events</option>
            {events.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="mpr-birthday__field">
          <span className="mpr-birthday__label">Member</span>
          <input
            className="mpr-input mpr-input--boxed"
            type="search"
            value={member}
            placeholder="Name or email"
            onChange={(e) => setMember(e.target.value)}
          />
        </label>
        <label className="mpr-review__check">
          <input
            type="checkbox"
            checked={flaggedOnly}
            onChange={(e) => setFlaggedOnly(e.target.checked)}
          />{" "}
          Flagged only
        </label>
        <label className="mpr-review__check">
          <input
            type="checkbox"
            checked={showRemoved}
            onChange={(e) => setShowRemoved(e.target.checked)}
          />{" "}
          Show removed
        </label>
        <a className="mc-btn" href={REVIEW_CSV} download>
          Download CSV
        </a>
      </div>

      {shown.length === 0 ? (
        <p className="mc-panel__text">No marks to show.</p>
      ) : (
        <ul className="mpr-review">
          {shown.map((m) => (
            <MarkRow
              key={m.id}
              mark={m}
              onAuthError={onAuthError}
              onRemoved={(removed) =>
                setMarks((all) => all?.map((x) => (x.id === removed.id ? removed : x)) ?? null)
              }
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function MarkRow({
  mark,
  onRemoved,
  onAuthError,
}: {
  mark: AttendanceMark;
  onRemoved: (mark: AttendanceMark) => void;
  onAuthError: (error: unknown) => boolean;
}) {
  const [removing, setRemoving] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await removeAttendanceMark({ id: mark.id, reason: reason.trim() || undefined });
      onRemoved({
        ...mark,
        removedAt: new Date().toISOString(),
        removedReason: reason.trim() || null,
      });
      setRemoving(false);
    } catch (err) {
      if (!onAuthError(err)) setError(err instanceof Error ? err.message : "Couldn't remove it.");
    } finally {
      setBusy(false);
    }
  }

  const now = mark.currentStatus ? RSVP_STATUS_LABELS[mark.currentStatus] : "none recorded";
  return (
    <li
      className={`mpr-review__item${mark.flagged ? " mpr-review__item--flagged" : ""}${mark.removedAt ? " mpr-review__item--removed" : ""}`}
    >
      <div className="mpr-review__main">
        <p className="mpr-review__who">
          {mark.slug ? <a href={profileUrl(mark.slug)}>{mark.memberName}</a> : mark.memberName}{" "}
          <span className="mpr-review__muted">{mark.memberEmail}</span>
        </p>
        <p>
          <strong>{mark.eventTitle}</strong>
          {mark.eventStart && (
            <span className="mpr-review__muted"> · {date.format(new Date(mark.eventStart))}</span>
          )}
        </p>
        <p className="mpr-review__muted">
          Marked {dateTime.format(new Date(mark.markedAt))} · RSVP then{" "}
          {RSVP_STATUS_LABELS[mark.rsvpStatus]}, now {now}
          {mark.cancelled && " · event cancelled"}
        </p>
        {mark.flagged && !mark.removedAt && (
          <p className="mpr-review__flag">
            Flagged: {mark.cancelled ? "the event was cancelled" : `the RSVP is now ${now}`}.
          </p>
        )}
        {mark.photos.length > 0 ? (
          <p>
            Photos:{" "}
            {mark.photos.map((p, i) => (
              <span key={p.productUrl}>
                {i > 0 && ", "}
                <a href={p.productUrl} target="_blank" rel="noopener noreferrer">
                  {p.fileName}
                  <span className="sr-only"> (opens in new tab)</span>
                </a>
              </span>
            ))}
          </p>
        ) : (
          <p className="mpr-review__muted">No photo record.</p>
        )}
        {mark.removedAt && (
          <p className="mpr-review__muted">
            Removed {dateTime.format(new Date(mark.removedAt))}
            {mark.removedBy && ` by ${mark.removedBy}`}
            {mark.removedReason && `: ${mark.removedReason}`}
          </p>
        )}
      </div>

      {!mark.removedAt &&
        (removing ? (
          <form className="mpr-review__remove" onSubmit={remove}>
            <label className="mpr-birthday__field">
              <span className="mpr-birthday__label">Reason (optional)</span>
              <input
                className="mpr-input mpr-input--boxed"
                type="text"
                value={reason}
                maxLength={REMOVE_REASON_MAX}
                disabled={busy}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <p className="mpr-help">The photos stay in the album.</p>
            {error && (
              <p className="mc-alert mc-alert--error" role="alert">
                {error}
              </p>
            )}
            <p className="mc-panel__actions">
              <button type="submit" className="mc-btn mc-btn--primary" disabled={busy}>
                {busy ? "Removing…" : "Remove mark"}
              </button>
              <button
                type="button"
                className="mc-btn mc-btn--ghost"
                disabled={busy}
                onClick={() => setRemoving(false)}
              >
                Cancel
              </button>
            </p>
          </form>
        ) : (
          <button type="button" className="mc-btn mc-btn--ghost" onClick={() => setRemoving(true)}>
            Remove
          </button>
        ))}
    </li>
  );
}
