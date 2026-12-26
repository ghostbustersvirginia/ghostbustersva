/**
 * The public description and public times, shown while Public is on (PRD 023,
 * R4.2, R4.5, R4.9). The text stays in the draft when Public is turned off,
 * so turning it back on before closing the dialog brings it back.
 */
import { useId } from "react";
import type { EventDraft } from "../../../lib/member-calendar/event-draft";
import DescriptionEditor from "./DescriptionEditor";

interface Props {
  draft: EventDraft;
  /** Re-seeds the editor, as `DescriptionEditor`'s `version`. */
  version: number;
  descriptionProblem?: string;
  timesProblem?: string;
  conflict: boolean;
  /** Days in the event's multi-day group; above 1 shows "Applies to all N days" (R4.5). */
  dayCount: number;
  /** A new event: every day gets the same times. */
  creating?: boolean;
  onChange: (patch: Partial<EventDraft>) => void;
}

export default function PublicFields({
  draft,
  version,
  descriptionProblem,
  timesProblem,
  conflict,
  dayCount,
  creating = false,
  onChange,
}: Props) {
  const id = useId();
  return (
    <div className="mc-edit-public">
      {dayCount > 1 && (
        <p className="mc-alert mc-alert--info">
          Applies to all {dayCount} days.
          {!creating && " Each day keeps its own public times."}
        </p>
      )}
      <DescriptionEditor
        label="Public description"
        hint="Shown to the public instead of the description above."
        placeholder="Add a public description"
        html={draft.publicHtml}
        version={version}
        problem={descriptionProblem}
        conflict={conflict}
        onChange={(publicHtml) => onChange({ publicHtml })}
      />
      {!draft.allDay && (
        <fieldset
          className={`mc-edit-public__times${conflict ? " is-conflict" : ""}`}
          aria-describedby={`${id}-times-hint${timesProblem ? ` ${id}-times-problem` : ""}`}
        >
          <legend className="mc-edit-label">Public times (optional)</legend>
          <div className="mc-edit-when__row">
            <label>
              <span className="sr-only">Public start time</span>
              <input
                type="time"
                className="mc-edit-input"
                value={draft.publicStartTime}
                aria-invalid={Boolean(timesProblem)}
                onChange={(e) => onChange({ publicStartTime: e.target.value })}
              />
            </label>
            <span aria-hidden="true">to</span>
            <label>
              <span className="sr-only">Public end time</span>
              <input
                type="time"
                className="mc-edit-input"
                value={draft.publicEndTime}
                aria-invalid={Boolean(timesProblem)}
                onChange={(e) => onChange({ publicEndTime: e.target.value })}
              />
            </label>
            {(draft.publicStartTime || draft.publicEndTime) && (
              <button
                type="button"
                className="mc-btn mc-btn--small mc-btn--ghost"
                onClick={() => onChange({ publicStartTime: "", publicEndTime: "" })}
              >
                Clear
              </button>
            )}
          </div>
          <p id={`${id}-times-hint`} className="mc-edit-hint">
            When the public is welcome, if not the whole event. Leave empty to use the event's
            times.
          </p>
          {timesProblem && (
            <p id={`${id}-times-problem`} className="mc-edit-problem">
              {timesProblem}
            </p>
          )}
        </fieldset>
      )}
    </div>
  );
}
