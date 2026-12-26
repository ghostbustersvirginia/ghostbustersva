/**
 * The description, editable in place (PRD 018, R2, D5): bold, italic, link and
 * lists. The server sanitizes it to the display allowlist on save, so what's
 * saved is what members see. Paste is plain text.
 */
import { useEffect, useId, useRef, useState, type MouseEvent } from "react";

interface Props {
  /** The field's label; "Description" by default. */
  label?: string;
  /** Shown under the label, such as the public description's (PRD 023, R4.2). */
  hint?: string;
  /** Shown while the field is empty. */
  placeholder?: string;
  /** Seed HTML; read once per `version`. */
  html: string;
  version: number;
  problem?: string;
  conflict: boolean;
  onChange: (html: string) => void;
}

const SAFE_URL = /^(https?:\/\/|mailto:|tel:)/i;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** `execCommand` is deprecated but still everywhere; the result is re-sanitized on save. */
function run(command: string, value?: string) {
  document.execCommand(command, false, value);
}

export default function DescriptionEditor({
  label = "Description",
  hint,
  placeholder = "Add a description",
  html,
  version,
  problem,
  conflict,
  onChange,
}: Props) {
  const id = useId();
  const editorRef = useRef<HTMLDivElement>(null);
  const savedRange = useRef<Range | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const linkInputRef = useRef<HTMLInputElement>(null);

  // Seed the content only when asked to, so typing isn't reset on re-render.
  useEffect(() => {
    if (editorRef.current) editorRef.current.innerHTML = html;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  useEffect(() => {
    if (linkOpen) linkInputRef.current?.focus();
  }, [linkOpen]);

  const emit = () => onChange(editorRef.current?.innerHTML ?? "");

  /** Toolbar buttons keep the editor's selection. */
  const keepSelection = (e: MouseEvent) => e.preventDefault();

  const format = (command: string) => {
    editorRef.current?.focus();
    run(command);
    emit();
  };

  const openLink = () => {
    const selection = window.getSelection();
    const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    savedRange.current =
      range && editorRef.current?.contains(range.commonAncestorContainer)
        ? range.cloneRange()
        : null;
    setLinkUrl("");
    setLinkError(null);
    setLinkOpen(true);
  };

  const applyLink = () => {
    const url = linkUrl.trim();
    if (!SAFE_URL.test(url)) {
      setLinkError("Links start with https://, mailto: or tel:.");
      return;
    }
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    const selection = window.getSelection();
    if (savedRange.current && selection) {
      selection.removeAllRanges();
      selection.addRange(savedRange.current);
    }
    if (!selection || selection.isCollapsed) {
      run("insertHTML", `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
    } else {
      run("createLink", url);
    }
    setLinkOpen(false);
    emit();
  };

  return (
    <div className={`mc-edit-description${conflict ? " is-conflict" : ""}`}>
      <span className="mc-edit-label" id={`${id}-label`}>
        {label}
      </span>
      {hint && (
        <p className="mc-edit-hint" id={`${id}-intro`}>
          {hint}
        </p>
      )}
      <div className="mc-edit-toolbar" role="toolbar" aria-label={`${label} formatting`}>
        <button
          type="button"
          className="mc-edit-tool"
          onMouseDown={keepSelection}
          onClick={() => format("bold")}
          aria-label="Bold"
          title="Bold"
        >
          <b aria-hidden="true">B</b>
        </button>
        <button
          type="button"
          className="mc-edit-tool"
          onMouseDown={keepSelection}
          onClick={() => format("italic")}
          aria-label="Italic"
          title="Italic"
        >
          <i aria-hidden="true">I</i>
        </button>
        <button
          type="button"
          className="mc-edit-tool"
          onMouseDown={keepSelection}
          onClick={() => format("insertUnorderedList")}
          aria-label="Bulleted list"
          title="Bulleted list"
        >
          <span aria-hidden="true">• List</span>
        </button>
        <button
          type="button"
          className="mc-edit-tool"
          onMouseDown={keepSelection}
          onClick={() => format("insertOrderedList")}
          aria-label="Numbered list"
          title="Numbered list"
        >
          <span aria-hidden="true">1. List</span>
        </button>
        <button
          type="button"
          className="mc-edit-tool"
          aria-expanded={linkOpen}
          onMouseDown={keepSelection}
          onClick={openLink}
        >
          Link
        </button>
      </div>
      {linkOpen && (
        <div className="mc-edit-link">
          <label className="sr-only" htmlFor={`${id}-link`}>
            Link address
          </label>
          <input
            ref={linkInputRef}
            id={`${id}-link`}
            type="url"
            className="mc-edit-input"
            placeholder="https://"
            value={linkUrl}
            aria-invalid={Boolean(linkError)}
            aria-describedby={linkError ? `${id}-link-error` : undefined}
            onChange={(e) => setLinkUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyLink();
              } else if (e.key === "Escape") {
                // Close the link field, not the dialog.
                e.preventDefault();
                e.stopPropagation();
                setLinkOpen(false);
                editorRef.current?.focus();
              }
            }}
          />
          <button type="button" className="mc-btn mc-btn--small" onClick={applyLink}>
            Add link
          </button>
          <button
            type="button"
            className="mc-btn mc-btn--small mc-btn--ghost"
            onClick={() => {
              setLinkOpen(false);
              editorRef.current?.focus();
            }}
          >
            Cancel
          </button>
          {linkError && (
            <p id={`${id}-link-error`} className="mc-edit-problem">
              {linkError}
            </p>
          )}
        </div>
      )}
      <div
        ref={editorRef}
        className="mc-dialog__description mc-edit-description__area"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-labelledby={`${id}-label`}
        aria-describedby={`${hint ? `${id}-intro ` : ""}${id}-hint${problem ? ` ${id}-problem` : ""}`}
        data-placeholder={placeholder}
        onInput={emit}
        onPaste={(e) => {
          e.preventDefault();
          run("insertText", e.clipboardData.getData("text/plain"));
          emit();
        }}
      />
      <p id={`${id}-hint`} className="mc-edit-hint">
        Formatting the site doesn't show, such as headings and colors, is removed when you save a
        changed description.
      </p>
      {problem && (
        <p id={`${id}-problem`} className="mc-edit-problem">
          {problem}
        </p>
      )}
    </div>
  );
}
