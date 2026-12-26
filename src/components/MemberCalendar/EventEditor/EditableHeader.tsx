/** Chapter, Interest, Public and title controls, in the dialog header's place (PRD 018, R3.2; PRD 023, R4.1). */
import { forwardRef, useId, useRef } from "react";
import { CHAPTERS, GENERAL_LABEL, isChapterKey } from "../../../lib/member-calendar/chapters";
import { MAX_TITLE_LENGTH, type EventDraft } from "../../../lib/member-calendar/event-draft";

interface Props {
  draft: EventDraft;
  problem?: string;
  conflict: boolean;
  onChange: (patch: Partial<EventDraft>) => void;
}

const EditableHeader = forwardRef<HTMLInputElement, Props>(function EditableHeader(
  { draft, problem, conflict, onChange },
  titleRef,
) {
  const id = useId();
  /** Public before Interest was checked, to restore if it's unchecked again (R4.10). */
  const wasPublic = useRef(draft.isPublic);
  return (
    <div className="mc-edit-header">
      <div className="mc-edit-header__tags">
        <label className="sr-only" htmlFor={`${id}-chapter`}>
          Chapter
        </label>
        <select
          id={`${id}-chapter`}
          className="mc-edit-input mc-edit-select"
          value={draft.chapter ?? ""}
          onChange={(e) =>
            onChange({ chapter: isChapterKey(e.target.value) ? e.target.value : null })
          }
        >
          <option value="">{GENERAL_LABEL}</option>
          {CHAPTERS.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
        <label className="mc-edit-check">
          <input
            type="checkbox"
            checked={draft.interest}
            // Interest events are never public (PRD 023, R4.10). The public text stays in
            // the draft, so unchecking Interest again before saving brings it back.
            onChange={(e) =>
              onChange(
                e.target.checked
                  ? { interest: true, isPublic: false }
                  : { interest: false, isPublic: wasPublic.current },
              )
            }
          />{" "}
          Gauging interest
        </label>
        <label
          className={`mc-edit-check${draft.interest ? " is-disabled" : ""}`}
          title={draft.interest ? "Interest events can't be public." : undefined}
        >
          <input
            type="checkbox"
            checked={draft.isPublic && !draft.interest}
            disabled={draft.interest}
            aria-describedby={draft.interest ? `${id}-public-hint` : undefined}
            onChange={(e) => {
              wasPublic.current = e.target.checked;
              onChange({ isPublic: e.target.checked });
            }}
          />{" "}
          Public event
        </label>
      </div>
      {draft.interest && (
        <p id={`${id}-public-hint`} className="mc-edit-hint">
          Interest events can't be public.
        </p>
      )}
      <label className="sr-only" htmlFor={`${id}-title`}>
        Title
      </label>
      <input
        ref={titleRef}
        id={`${id}-title`}
        className={`mc-edit-input mc-edit-title${conflict ? " is-conflict" : ""}`}
        value={draft.title}
        maxLength={MAX_TITLE_LENGTH}
        aria-invalid={Boolean(problem)}
        aria-describedby={problem ? `${id}-title-problem` : undefined}
        onChange={(e) => onChange({ title: e.target.value })}
      />
      {problem && (
        <p id={`${id}-title-problem`} className="mc-edit-problem">
          {problem}
        </p>
      )}
    </div>
  );
});

export default EditableHeader;
