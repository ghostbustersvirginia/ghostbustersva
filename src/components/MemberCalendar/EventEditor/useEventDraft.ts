/** Draft state for the event editor (PRD 018, R3). */
import { useCallback, useMemo, useState } from "react";
import {
  diffDraft,
  draftFromEvent,
  rebaseDraft,
  validateDraft,
  type EventDraft,
} from "../../../lib/member-calendar/event-draft";
import type { CalendarEvent, EventEditField } from "../../../lib/member-calendar/types";

/** `creating`: a new event, which also checks the multi-day rules (PRD 019, R5.5). */
export function useEventDraft(event: CalendarEvent, creating = false) {
  /** The event as the editor started from it: the `from` of every change. */
  const [base, setBase] = useState(event);
  const [draft, setDraft] = useState(() => draftFromEvent(event));
  /** Bumped when the description must be re-seeded from the draft. */
  const [descriptionVersion, setDescriptionVersion] = useState(0);

  const changes = useMemo(() => diffDraft(base, draft), [base, draft]);
  const problems = useMemo(() => validateDraft(base, draft, creating), [base, draft, creating]);
  const dirty = Object.keys(changes).length > 0;
  const valid = Object.keys(problems).length === 0;

  const update = useCallback((patch: Partial<EventDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
  }, []);

  /** Starts over from `next`, as after a save or when entering edit mode. */
  const reset = useCallback((next: CalendarEvent) => {
    setBase(next);
    setDraft(draftFromEvent(next));
    setDescriptionVersion((v) => v + 1);
  }, []);

  /** After a conflict: Google's values for `conflicts`, the editor's for the rest (R4.4). */
  const rebase = useCallback((current: CalendarEvent, conflicts: EventEditField[]) => {
    setBase(current);
    setDraft((d) => rebaseDraft(d, current, conflicts));
    if (conflicts.includes("description")) setDescriptionVersion((v) => v + 1);
  }, []);

  return {
    base,
    draft,
    changes,
    problems,
    dirty,
    valid,
    update,
    reset,
    rebase,
    descriptionVersion,
  };
}

export type EventDraftApi = ReturnType<typeof useEventDraft>;
