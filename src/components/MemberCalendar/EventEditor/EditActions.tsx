/**
 * Cancel and Save in the dialog header (PRD 018, R3.3), and the series choice
 * shown before saving an occurrence (R3.7). "Save and notify" comes in phase 5.
 */
import { useEffect, useId, useRef } from "react";
import type { EventEditScope } from "../../../lib/member-calendar/types";

interface ActionsProps {
  canSave: boolean;
  saving: boolean;
  onCancel: () => void;
  onSave: () => void;
}

export function EditActions({ canSave, saving, onCancel, onSave }: ActionsProps) {
  return (
    <div className="mc-edit-actions">
      <button
        type="button"
        className="mc-btn mc-btn--small mc-btn--ghost"
        onClick={onCancel}
        disabled={saving}
      >
        Cancel
      </button>
      <button
        type="button"
        className="mc-btn mc-btn--small mc-btn--primary"
        onClick={onSave}
        disabled={!canSave || saving}
      >
        {saving ? "Saving…" : "Save"}
      </button>
    </div>
  );
}

const FIELD_NAMES: Record<string, string> = {
  title: "title",
  location: "location",
  description: "description",
};

interface ScopeProps {
  /** The date or time changed, so only "This event" is possible. */
  whenChanged: boolean;
  /** Occurrences with their own value, per changed field; null while loading. */
  ownValues: Record<string, number> | null;
  saving: boolean;
  onChoose: (scope: EventEditScope) => void;
  onBack: () => void;
}

/** Which events to change: this occurrence, or the whole series. */
export function ScopeChoice({ whenChanged, ownValues, saving, onChoose, onBack }: ScopeProps) {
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
    </div>
  );
}
