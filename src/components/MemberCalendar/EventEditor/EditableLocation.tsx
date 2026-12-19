/** The location field (PRD 018, R2). Free text: venues, addresses, "Discord". */
import { useId } from "react";
import { MAX_LOCATION_LENGTH } from "../../../lib/member-calendar/event-draft";

interface Props {
  value: string;
  problem?: string;
  conflict: boolean;
  onChange: (location: string) => void;
}

export default function EditableLocation({ value, problem, conflict, onChange }: Props) {
  const id = useId();
  return (
    <div className="mc-edit-field">
      <label className="mc-edit-label" htmlFor={`${id}-location`}>
        Location
      </label>
      <input
        id={`${id}-location`}
        className={`mc-edit-input${conflict ? " is-conflict" : ""}`}
        value={value}
        maxLength={MAX_LOCATION_LENGTH}
        placeholder="Venue name or address"
        autoComplete="off"
        aria-invalid={Boolean(problem)}
        aria-describedby={problem ? `${id}-problem` : undefined}
        onChange={(e) => onChange(e.target.value)}
      />
      {problem && (
        <p id={`${id}-problem`} className="mc-edit-problem">
          {problem}
        </p>
      )}
    </div>
  );
}
