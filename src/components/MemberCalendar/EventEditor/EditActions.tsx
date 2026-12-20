/**
 * Cancel, Save and Save and notify in the dialog header (PRD 018, R3.3,
 * R6.4), or Cancel and Create event for a new one (PRD 019, R2.5), and the
 * series choice shown before saving an occurrence (R3.7).
 */
import { useEffect, useId, useRef } from "react";
import type { EventEditScope } from "../../../lib/member-calendar/types";

interface ActionsProps {
  canSave: boolean;
  /** Set while a save is running: which button started it. */
  saving: "save" | "notify" | null;
  /** People with Yes or Maybe on this event. */
  goingCount: number;
  /** A series may have people going on other dates, so notify stays available. */
  recurring: boolean;
  onCancel: () => void;
  onSave: (notify: boolean) => void;
  /** A new event: "Create event" and no notify (PRD 019, R2.5). */
  creating?: boolean;
}

export function EditActions({
  canSave,
  saving,
  goingCount,
  recurring,
  onCancel,
  onSave,
  creating = false,
}: ActionsProps) {
  const noOneGoing = goingCount === 0 && !recurring;
  if (creating) {
    return (
      <div className="mc-edit-actions">
        <button
          type="button"
          className="mc-btn mc-btn--small mc-btn--ghost"
          onClick={onCancel}
          disabled={saving !== null}
        >
          Cancel
        </button>
        <button
          type="button"
          className="mc-btn mc-btn--small mc-btn--primary"
          onClick={() => onSave(false)}
          disabled={!canSave || saving !== null}
        >
          {saving ? "Creating…" : "Create event"}
        </button>
      </div>
    );
  }
  return (
    <div className="mc-edit-actions">
      <button
        type="button"
        className="mc-btn mc-btn--small mc-btn--ghost"
        onClick={onCancel}
        disabled={saving !== null}
      >
        Cancel
      </button>
      <button
        type="button"
        className="mc-btn mc-btn--small"
        onClick={() => onSave(true)}
        disabled={!canSave || saving !== null || noOneGoing}
        title={noOneGoing ? "No one has said Yes or Maybe yet." : undefined}
      >
        {saving === "notify" ? (
          "Saving…"
        ) : (
          <>
            Save and notify
            {goingCount > 0 && (
              <>
                {" "}
                <span className="mc-edit-count">{goingCount}</span>
                <span className="sr-only"> {goingCount === 1 ? "person" : "people"}</span>
              </>
            )}
          </>
        )}
      </button>
      <button
        type="button"
        className="mc-btn mc-btn--small mc-btn--primary"
        onClick={() => onSave(false)}
        disabled={!canSave || saving !== null}
      >
        {saving === "save" ? "Saving…" : "Save"}
      </button>
    </div>
  );
}

const FIELD_NAMES: Record<string, string> = {
  title: "title",
  location: "location",
  description: "description",
  image: "image",
};

interface ScopeProps {
  /** The date or time changed, so only "This event" is possible. */
  whenChanged: boolean;
  /** Occurrences with their own value, per changed field; null while loading. */
  ownValues: Record<string, number> | null;
  /** "Save and notify" started this: say who gets emailed for each choice (R6.3). */
  notify: boolean;
  saving: boolean;
  onChoose: (scope: EventEditScope) => void;
  onBack: () => void;
}

/** Which events to change: this occurrence, or the whole series. */
export function ScopeChoice({
  whenChanged,
  ownValues,
  notify,
  saving,
  onChoose,
  onBack,
}: ScopeProps) {
  const id = useId();
  const firstRef = useRef<HTMLButtonElement>(null);
  useEffect(() => firstRef.current?.focus(), []);
  const replaced = Object.entries(ownValues ?? {}).filter(([, n]) => n > 0);

  return (
    <div className="mc-edit-prompt" role="group" aria-labelledby={id}>
      <p id={id} className="mc-edit-prompt__text">
        This event repeats. Save your changes to:
      </p>
      <div className="mc-edit-prompt__actions">
        <button
          ref={firstRef}
          type="button"
          className="mc-btn mc-btn--small mc-btn--primary"
          disabled={saving}
          onClick={() => onChoose("single")}
        >
          This event
        </button>
        <button
          type="button"
          className="mc-btn mc-btn--small"
          disabled={saving || whenChanged}
          aria-describedby={`${id}-series-note`}
          onClick={() => onChoose("series")}
        >
          All events in the series
        </button>
        <button
          type="button"
          className="mc-btn mc-btn--small mc-btn--ghost"
          disabled={saving}
          onClick={onBack}
        >
          Back
        </button>
      </div>
      <p id={`${id}-series-note`} className="mc-edit-hint">
        {whenChanged
          ? "A new date or time can only be saved to this event."
          : ownValues === null
            ? "Checking the other events in the series…"
            : replaced.length === 0
              ? "Every event in the series gets these changes."
              : replaced
                  .map(
                    ([field, n]) =>
                      `${n} ${n === 1 ? "event has its" : "events have their"} own ${FIELD_NAMES[field] ?? field}.`,
                  )
                  .join(" ") + " Saving to all events replaces it."}
      </p>
      {notify && (
        <p className="mc-edit-hint">
          Emails go to people with Yes or Maybe on this event, or for all events, on any of them in
          the next 60 days.
        </p>
      )}
    </div>
  );
}
