/** "Discard your changes?", inline in the dialog, never window.confirm (PRD 018, R3.8). */
import { useEffect, useId, useRef } from "react";

interface Props {
  onKeep: () => void;
  onDiscard: () => void;
}

export default function DiscardPrompt({ onKeep, onDiscard }: Props) {
  const id = useId();
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => keepRef.current?.focus(), []);
  return (
    <div className="mc-edit-prompt" role="alertdialog" aria-labelledby={id}>
      <p id={id} className="mc-edit-prompt__text">
        Discard your changes?
      </p>
      <div className="mc-edit-prompt__actions">
        <button ref={keepRef} type="button" className="mc-btn mc-btn--small" onClick={onKeep}>
          Keep editing
        </button>
        <button type="button" className="mc-btn mc-btn--small mc-btn--ghost" onClick={onDiscard}>
          Discard
        </button>
      </div>
    </div>
  );
}
