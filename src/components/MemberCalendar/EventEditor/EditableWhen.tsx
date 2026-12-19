/** All-day checkbox and date and time inputs, in Eastern time (PRD 018, R2). */
import { useId } from "react";
import type { EventDraft } from "../../../lib/member-calendar/event-draft";

interface Props {
  draft: EventDraft;
  problem?: string;
  conflict: boolean;
  onChange: (patch: Partial<EventDraft>) => void;
}

export default function EditableWhen({ draft, problem, conflict, onChange }: Props) {
  const id = useId();
  const setStartDate = (startDate: string) =>
    // Keep the end on or after the start, as a convenience.
    onChange(
      draft.endDate && draft.endDate < startDate
        ? { startDate, endDate: startDate }
        : { startDate },
    );
  const setAllDay = (allDay: boolean) =>
    onChange(
      allDay
        ? { allDay }
        : { allDay, startTime: draft.startTime || "18:00", endTime: draft.endTime || "20:00" },
    );

  return (
    <fieldset
      className={`mc-edit-when${conflict ? " is-conflict" : ""}`}
      aria-describedby={problem ? `${id}-problem` : undefined}
    >
      <legend className="sr-only">Date and time (Eastern)</legend>
      <label className="mc-edit-check">
        <input
          type="checkbox"
          checked={draft.allDay}
          onChange={(e) => setAllDay(e.target.checked)}
        />{" "}
        All day
      </label>
      <div className="mc-edit-when__row">
        <label>
          <span className="mc-edit-label">Starts</span>
          <input
            type="date"
            className="mc-edit-input"
            value={draft.startDate}
            required
            aria-invalid={Boolean(problem)}
            onChange={(e) => setStartDate(e.target.value)}
          />
        </label>
        {!draft.allDay && (
          <label>
            <span className="sr-only">Start time</span>
            <input
              type="time"
              className="mc-edit-input"
              value={draft.startTime}
              required
              aria-invalid={Boolean(problem)}
              onChange={(e) => onChange({ startTime: e.target.value })}
            />
          </label>
        )}
      </div>
      <div className="mc-edit-when__row">
        <label>
          <span className="mc-edit-label">Ends</span>
          <input
            type="date"
            className="mc-edit-input"
            value={draft.endDate}
            min={draft.startDate}
            required
            aria-invalid={Boolean(problem)}
            onChange={(e) => onChange({ endDate: e.target.value })}
          />
        </label>
        {!draft.allDay && (
          <label>
            <span className="sr-only">End time</span>
            <input
              type="time"
              className="mc-edit-input"
              value={draft.endTime}
              required
              aria-invalid={Boolean(problem)}
              onChange={(e) => onChange({ endTime: e.target.value })}
            />
          </label>
        )}
      </div>
      <p className="mc-edit-hint">Eastern time.</p>
      {problem && (
        <p id={`${id}-problem`} className="mc-edit-problem">
          {problem}
        </p>
      )}
    </fieldset>
  );
}
