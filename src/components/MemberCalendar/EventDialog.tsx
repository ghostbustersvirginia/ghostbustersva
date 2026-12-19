import { useEffect, useRef, useState } from "react";
import { FaDiscord, FaPencil } from "react-icons/fa6";
import { getChapter, GENERAL_SHORT } from "../../lib/member-calendar/chapters";
import type {
  CalendarEvent,
  EventEditField,
  EventEditResponse,
  EventEditScope,
  GoogleResponseStatus,
  RsvpChoice,
  RsvpResponse,
  RsvpScope,
} from "../../lib/member-calendar/types";
import { EditConflictApiError, fetchSeriesOwnValues, saveEventEdit, sendRsvp } from "./api";
import { eventImageUrl, formatEventWhen, formatShortDate, STATUS_LABEL } from "./format";
import EventLocation from "./EventLocation";
import DescriptionEditor from "./EventEditor/DescriptionEditor";
import DiscardPrompt from "./EventEditor/DiscardPrompt";
import { EditActions, ScopeChoice } from "./EventEditor/EditActions";
import EditableHeader from "./EventEditor/EditableHeader";
import EditableLocation from "./EventEditor/EditableLocation";
import EditableWhen from "./EventEditor/EditableWhen";
import { useEventDraft } from "./EventEditor/useEventDraft";

interface Props {
  event: CalendarEvent;
  onClose: () => void;
  onUpdated: (result: RsvpResponse, scope: RsvpScope) => void;
  onAuthError: (error: unknown) => boolean;
  /** Home location and distance for directions (PRD 009, R7.4). */
  home?: { lat: number; lng: number } | null;
  distance?: string | null;
  /** The viewer is in the event editors group (PRD 018, R1). */
  canEdit?: boolean;
  /** An edit was saved (PRD 018, R3.9). */
  onEdited?: (event: CalendarEvent, scope: EventEditScope) => void;
}

/** Shown after a save (PRD 018, R3.9, R4.6, R5.2). */
function savedMessage(result: EventEditResponse): { kind: "ok" | "error"; text: string } {
  if (result.rsvpRestore === "failed") {
    return {
      kind: "error",
      text: "Saved, but Google cleared RSVPs when the time moved and some couldn't be put back. Check “Who's going” and ask people to RSVP again if needed.",
    };
  }
  const n = result.replacedOverrides;
  return {
    kind: "ok",
    text:
      n > 0
        ? `Saved. ${n} ${n === 1 ? "event" : "events"} in the series had ${n === 1 ? "its" : "their"} own values, now replaced.`
        : "Saved.",
  };
}

const CONFLICT_NAMES: Record<EventEditField, string> = {
  title: "title",
  when: "date and time",
  location: "location",
  description: "description",
};

const CHOICES: { value: Exclude<RsvpChoice, "remove">; label: string }[] = [
  { value: "accepted", label: "Yes" },
  { value: "tentative", label: "Maybe" },
  { value: "declined", label: "No" },
];

const GROUPS: { status: GoogleResponseStatus; label: string }[] = [
  { status: "accepted", label: "Going" },
  { status: "tentative", label: "Maybe" },
  { status: "declined", label: "Not going" },
];

/** Event details and RSVP (PRD 008, R5, R6). */
export default function EventDialog({
  event,
  onClose,
  onUpdated,
  onAuthError,
  home = null,
  distance = null,
  canEdit = false,
  onEdited,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [scope, setScope] = useState<RsvpScope>("single");
  const [pending, setPending] = useState<RsvpChoice | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Edit mode (PRD 018, R3).
  const editor = useEventDraft(event);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discard, setDiscard] = useState<"cancel" | "close" | null>(null);
  const [choosingScope, setChoosingScope] = useState(false);
  const [ownValues, setOwnValues] = useState<Record<string, number> | null>(null);
  const [conflicts, setConflicts] = useState<EventEditField[]>([]);
  const [editMessage, setEditMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const wasEditing = useRef(false);

  useEffect(() => {
    if (editing) titleInputRef.current?.focus();
    else if (wasEditing.current) editButtonRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  function startEditing() {
    editor.reset(event);
    setConflicts([]);
    setEditMessage(null);
    setEditing(true);
  }

  function stopEditing() {
    setEditing(false);
    setDiscard(null);
    setChoosingScope(false);
    setConflicts([]);
  }

  /** Close button, backdrop and Escape ask first when there are changes (R3.8). */
  function requestClose() {
    if (editing && editor.dirty) setDiscard("close");
    else dialogRef.current?.close();
  }

  function requestCancel() {
    if (editor.dirty) setDiscard("cancel");
    else stopEditing();
  }

  function confirmDiscard() {
    if (discard === "close") {
      dialogRef.current?.close();
      return;
    }
    editor.reset(event);
    stopEditing();
  }

  async function startSave() {
    setEditMessage(null);
    if (!event.recurringEventId) {
      await save("single");
      return;
    }
    setChoosingScope(true);
    const fields = (["title", "location", "description"] as const).filter(
      (f) => editor.changes[f] !== undefined,
    );
    if (editor.changes.when || fields.length === 0) {
      setOwnValues({});
      return;
    }
    setOwnValues(null);
    try {
      setOwnValues(await fetchSeriesOwnValues(event.id, [...fields]));
    } catch {
      // The choice still works; the note just can't say how many.
      setOwnValues({});
    }
  }

  async function save(editScope: EventEditScope) {
    setSaving(true);
    setEditMessage(null);
    try {
      const result = await saveEventEdit({
        eventId: editor.base.id,
        scope: editScope,
        notify: false,
        changes: editor.changes,
      });
      onEdited?.(result.event, editScope);
      editor.reset(result.event);
      stopEditing();
      setEditMessage(savedMessage(result));
    } catch (error) {
      setChoosingScope(false);
      if (onAuthError(error)) return;
      if (error instanceof EditConflictApiError) {
        editor.rebase(error.event, error.fields);
        setConflicts(error.fields);
        setEditMessage({
          kind: "error",
          text: `Someone else changed the ${error.fields.map((f) => CONFLICT_NAMES[f]).join(" and ")} while you were editing. Your other changes are kept; check the highlighted fields and save again.`,
        });
        return;
      }
      setEditMessage({
        kind: "error",
        text: error instanceof Error ? error.message : "Your changes couldn't be saved.",
      });
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  useEffect(() => {
    setMessage(null);
    setScope("single");
  }, [event.id]);

  const chapter = getChapter(event.chapter);
  const isRecurring = Boolean(event.recurringEventId);

  async function submit(choice: RsvpChoice) {
    setPending(choice);
    setMessage(null);
    try {
      const result = await sendRsvp(event.id, choice, isRecurring ? scope : "single");
      onUpdated(result, isRecurring ? scope : "single");
      const label = choice === "remove" ? "RSVP removed" : `RSVP saved: ${STATUS_LABEL[choice]}`;
      if (result.failed.length > 0) {
        setMessage({
          kind: "error",
          text: `${label}, but these dates couldn't be updated: ${result.failed
            .map((f) => formatShortDate(f.start))
            .join(", ")}. Try them individually.`,
        });
      } else if (scope === "following" && isRecurring && result.appliedThrough) {
        setMessage({
          kind: "ok",
          text: `${label} for this and following events, through ${formatShortDate(result.appliedThrough)}.`,
        });
      } else {
        setMessage({ kind: "ok", text: `${label}.` });
      }
    } catch (error) {
      if (onAuthError(error)) return;
      setMessage({
        kind: "error",
        text: error instanceof Error ? error.message : "Your RSVP couldn't be saved.",
      });
    } finally {
      setPending(null);
    }
  }

  const titleId = `mc-dialog-title-${event.id}`;
  const { draft, problems } = editor;
  const rsvpLocked = pending !== null || editing;

  return (
    <dialog
      ref={dialogRef}
      className={`mc-dialog${editing ? " is-editing" : ""}`}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(e) => {
        if (editing && editor.dirty) {
          e.preventDefault();
          setDiscard("close");
        }
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) requestClose();
      }}
    >
      <div className="mc-dialog__body">
        {editing ? (
          <header className="mc-dialog__header mc-dialog__header--editing">
            <h2 id={titleId} className="sr-only">
              Editing {event.title}
            </h2>
            <EditableHeader
              ref={titleInputRef}
              draft={draft}
              problem={problems.title}
              conflict={conflicts.includes("title")}
              onChange={editor.update}
            />
            <EditActions
              canSave={editor.dirty && editor.valid && !choosingScope}
              saving={saving}
              onCancel={requestCancel}
              onSave={startSave}
            />
            <button
              type="button"
              className="mc-dialog__close"
              aria-label="Close event details"
              onClick={requestClose}
            >
              ×
            </button>
          </header>
        ) : (
          <header className="mc-dialog__header">
            <span
              className={`mc-chip${chapter?.virtual ? " mc-chip--virtual" : ""}`}
              style={
                chapter ? { backgroundColor: chapter.color, color: chapter.textColor } : undefined
              }
            >
              {chapter?.virtual && <VirtualIcon />}
              {chapter?.short ?? GENERAL_SHORT}
            </span>
            {event.interest && <span className="mc-chip mc-chip--interest">Interest</span>}
            <h2 id={titleId} className="mc-dialog__title">
              {event.title}
            </h2>
            {canEdit && event.organizedBySite && (
              <button
                ref={editButtonRef}
                type="button"
                className="mc-btn mc-btn--small mc-btn--ghost mc-dialog__edit"
                onClick={startEditing}
              >
                <FaPencil aria-hidden="true" /> Edit
              </button>
            )}
            <button
              type="button"
              className="mc-dialog__close"
              aria-label="Close event details"
              onClick={requestClose}
            >
              ×
            </button>
          </header>
        )}

        {discard && <DiscardPrompt onKeep={() => setDiscard(null)} onDiscard={confirmDiscard} />}
        {editing && choosingScope && !discard && (
          <ScopeChoice
            whenChanged={Boolean(editor.changes.when)}
            ownValues={ownValues}
            saving={saving}
            onChoose={save}
            onBack={() => setChoosingScope(false)}
          />
        )}
        <div aria-live="polite">
          {editMessage && (
            <p className={`mc-alert mc-alert--${editMessage.kind === "ok" ? "ok" : "error"}`}>
              {editMessage.text}
            </p>
          )}
        </div>

        {event.image && (
          <img
            className="mc-dialog__image"
            src={eventImageUrl(event, 1200) ?? undefined}
            srcSet={`${eventImageUrl(event, 640)} 640w, ${eventImageUrl(event, 1200)} 1200w`}
            sizes="(max-width: 700px) 100vw, 640px"
            alt={event.title}
            decoding="async"
            onError={(e) => {
              e.currentTarget.hidden = true;
            }}
          />
        )}

        {editing ? (
          <EditableWhen
            draft={draft}
            problem={problems.when}
            conflict={conflicts.includes("when")}
            onChange={editor.update}
          />
        ) : (
          <p className="mc-dialog__when">{formatEventWhen(event)}</p>
        )}
        {canEdit && !event.organizedBySite && (
          <p className="mc-edit-hint">
            Created on a personal calendar. Edit it in Google Calendar.
          </p>
        )}
        {event.interest && (
          <p className="mc-alert mc-alert--info">
            This event is gauging interest. RSVP to let the organizers know if you'd join.
          </p>
        )}

        {editing && (
          <DescriptionEditor
            html={draft.descriptionHtml}
            version={editor.descriptionVersion}
            problem={problems.description}
            conflict={conflicts.includes("description")}
            onChange={(descriptionHtml) => editor.update({ descriptionHtml })}
          />
        )}
        {!editing && event.descriptionHtml && (
          <div
            className="mc-dialog__description"
            // Sanitized server-side with an allowlist (R8).
            dangerouslySetInnerHTML={{ __html: event.descriptionHtml }}
          />
        )}

        {(event.htmlLink || event.discordThreadUrl) && (
          <p className="mc-dialog__links">
            {event.htmlLink && (
              <a href={event.htmlLink} target="_blank" rel="noopener noreferrer">
                View in Google Calendar<span className="sr-only"> (opens in new tab)</span>
              </a>
            )}
            {event.discordThreadUrl && (
              <a
                className="mc-dialog__discord"
                href={event.discordThreadUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <FaDiscord aria-hidden="true" /> Discuss on Discord
                <span className="sr-only"> (opens in new tab)</span>
              </a>
            )}
          </p>
        )}

        <section className="mc-rsvp" aria-label="RSVP" aria-disabled={editing || undefined}>
          <h3 className="mc-rsvp__title">Your RSVP</h3>
          {event.rsvpAllowed ? (
            <>
              {isRecurring && (
                <fieldset className="mc-rsvp__scope">
                  <legend className="sr-only">Apply RSVP to</legend>
                  <label>
                    <input
                      type="radio"
                      name={`scope-${event.id}`}
                      checked={scope === "single"}
                      onChange={() => setScope("single")}
                    />{" "}
                    This event only
                  </label>
                  <label>
                    <input
                      type="radio"
                      name={`scope-${event.id}`}
                      checked={scope === "following"}
                      onChange={() => setScope("following")}
                    />{" "}
                    This and following events
                  </label>
                </fieldset>
              )}
              <div className="mc-rsvp__buttons" role="group" aria-label="RSVP choices">
                {CHOICES.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    className={`mc-btn mc-rsvp__btn${event.myStatus === c.value ? " is-current" : ""}`}
                    aria-pressed={event.myStatus === c.value}
                    disabled={rsvpLocked}
                    onClick={() => submit(c.value)}
                  >
                    {pending === c.value ? "Saving…" : c.label}
                  </button>
                ))}
                {event.myStatus && (
                  <button
                    type="button"
                    className="mc-btn mc-btn--ghost mc-rsvp__btn"
                    disabled={rsvpLocked}
                    onClick={() => submit("remove")}
                  >
                    {pending === "remove" ? "Removing…" : "Remove RSVP"}
                  </button>
                )}
              </div>
              <p className="mc-rsvp__note">
                Yes or Maybe sends you a Google Calendar invitation from
                calendar-automation@ghostbustersva.com. If the event doesn't appear on your
                calendar, accept the invitation in the email. Remove takes it off again.
              </p>
              <p className="mc-rsvp__note">
                Changing a Yes within 2 hours of the start time is recorded for organizers.
              </p>
            </>
          ) : (
            <p className="mc-alert mc-alert--info">{event.rsvpBlockedReason}</p>
          )}
          <div aria-live="polite">
            {message && (
              <p className={`mc-alert mc-alert--${message.kind === "ok" ? "ok" : "error"}`}>
                {message.text}
              </p>
            )}
          </div>
        </section>

        {editing ? (
          <EditableLocation
            value={draft.location}
            problem={problems.location}
            conflict={conflicts.includes("location")}
            onChange={(location) => editor.update({ location })}
          />
        ) : (
          (event.location || event.mapUrl) && (
            <section className="mc-location-section">
              <EventLocation event={event} home={home} distance={distance} />
            </section>
          )
        )}

        {event.changedSinceRsvp && (
          <div className="mc-alert mc-alert--warn" role="status">
            <strong>Changed since you RSVP'd.</strong> The time, place or title was updated.
            {event.myStatus && event.myStatus !== "needsAction" && (
              <>
                {" "}
                <button
                  type="button"
                  className="mc-link-btn"
                  disabled={rsvpLocked}
                  onClick={() => submit(event.myStatus as RsvpChoice)}
                >
                  Confirm my RSVP ({STATUS_LABEL[event.myStatus]})
                </button>
              </>
            )}
          </div>
        )}

        <section className="mc-attendees" aria-label="Who's going">
          <h3 className="mc-rsvp__title">
            Who's going{" "}
            <span className="mc-attendees__counts">
              {event.counts.yes} yes · {event.counts.maybe} maybe · {event.counts.no} no
            </span>
          </h3>
          {GROUPS.map((group) => {
            const people = event.attendees.filter((a) => a.status === group.status);
            if (people.length === 0) return null;
            return (
              <div key={group.status} className="mc-attendees__group">
                <h4>{group.label}</h4>
                <ul>
                  {people.map((p, i) => (
                    <li key={`${p.name}-${i}`}>
                      {p.name}
                      {p.isMe && " (you)"}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
          {event.attendees.length === 0 && <p className="mc-panel__fine">No RSVPs yet.</p>}
        </section>
      </div>
    </dialog>
  );
}

export function VirtualIcon() {
  return (
    <svg
      className="mc-virtual-icon"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      role="img"
      aria-label="Virtual event"
    >
      <rect
        x="1.5"
        y="2.5"
        width="13"
        height="9"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path d="M5 14h6M8 11.5V14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}
