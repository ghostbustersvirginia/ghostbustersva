import { useEffect, useId, useRef, useState, type DragEvent } from "react";
import { ACCEPTED_IMAGE_TYPES, ImagePrepError, prepareImage } from "./resize-image";

/** The editor's image choice, kept with the other edits until Save (R3.6). */
export type ImageChoice =
  { action: "keep" } | { action: "set"; blob: Blob; url: string } | { action: "remove" };

export const KEEP_IMAGE: ImageChoice = { action: "keep" };

interface Props {
  /** The event's image now, or null. */
  currentUrl: string | null;
  choice: ImageChoice;
  onDone: (choice: ImageChoice) => void;
  onCancel: () => void;
}

/**
 * The nested image dialog (PRD 018, R3.6): choose or drop a PNG or JPEG,
 * preview it, or remove the image. Nothing is uploaded until the event is
 * saved.
 */
export default function ImageDialog({ currentUrl, choice, onDone, onCancel }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<ImageChoice>(choice);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const titleId = useId();
  // Object URLs made here and not handed back are released on close.
  const made = useRef<string[]>([]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    const urls = made.current;
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, []);

  async function choose(file: File | undefined) {
    if (!file) return;
    setError(null);
    setPreparing(true);
    try {
      const blob = await prepareImage(file);
      const url = URL.createObjectURL(blob);
      made.current.push(url);
      setPending({ action: "set", blob, url });
    } catch (e) {
      setError(e instanceof ImagePrepError ? e.message : "That image couldn't be used.");
    } finally {
      setPreparing(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    void choose(e.dataTransfer.files[0]);
  }

  function done() {
    if (pending.action === "set") {
      // The dialog behind takes this URL over; don't revoke it here.
      made.current = made.current.filter((url) => url !== pending.url);
    }
    onDone(pending);
  }

  const previewUrl =
    pending.action === "set" ? pending.url : pending.action === "remove" ? null : currentUrl;

  return (
    <dialog
      ref={dialogRef}
      className="mc-image-dialog"
      aria-labelledby={titleId}
      // A nested dialog's events reach the event dialog through React; keep them here.
      onCancel={(e) => {
        e.stopPropagation();
        e.preventDefault();
        onCancel();
      }}
      onClose={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === dialogRef.current) onCancel();
      }}
    >
      <h3 id={titleId} className="mc-image-dialog__title">
        Event image
      </h3>
      <div
        className={`mc-image-drop${dragging ? " is-dragging" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        {previewUrl ? (
          <img className="mc-image-drop__preview" src={previewUrl} alt="Image preview" />
        ) : (
          <p className="mc-image-drop__empty">
            {pending.action === "remove" ? "The image will be removed." : "No image."}
          </p>
        )}
        <p className="mc-image-drop__hint">
          {preparing ? "Preparing the image…" : "Drop a PNG or JPEG here, or choose one."}
        </p>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPTED_IMAGE_TYPES.join(",")}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => void choose(e.target.files?.[0])}
      />
      <div aria-live="polite">{error && <p className="mc-alert mc-alert--error">{error}</p>}</div>
      <div className="mc-image-dialog__actions">
        <button
          type="button"
          className="mc-btn mc-btn--small"
          disabled={preparing}
          onClick={() => inputRef.current?.click()}
        >
          Choose image
        </button>
        {previewUrl && (
          <button
            type="button"
            className="mc-btn mc-btn--small mc-btn--ghost"
            disabled={preparing}
            onClick={() => setPending(currentUrl ? { action: "remove" } : { action: "keep" })}
          >
            Remove image
          </button>
        )}
        <span className="mc-image-dialog__spacer" />
        <button type="button" className="mc-btn mc-btn--small mc-btn--ghost" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="mc-btn mc-btn--small mc-btn--primary"
          disabled={preparing}
          onClick={done}
        >
          Done
        </button>
      </div>
    </dialog>
  );
}
