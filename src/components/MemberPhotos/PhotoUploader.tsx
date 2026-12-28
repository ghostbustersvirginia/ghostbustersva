/**
 * Choose photos, add a note, upload (PRD 021, R3, R4). The bytes go straight
 * to Google; our server hands out the token and adds the photos to the album.
 */
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { FaCamera, FaXmark } from "react-icons/fa6";
import {
  PHOTO_ACCEPT,
  PHOTO_LIMITS,
  photoMimeType,
  skipReason,
  type PhotoCreateResponse,
} from "../../lib/member-calendar/photos";
import { profileUrl } from "../../lib/member-calendar/profile";
import { createPhotos, getPhotoUploadToken } from "../MemberCalendar/api";
import { runPool, TokenKeeper, UPLOAD_CONCURRENCY, uploadWithRetry } from "./upload-engine";

type Status = "ready" | "uploading" | "uploaded" | "added" | "failed";

interface Item {
  id: string;
  file: File;
  mimeType: string;
  preview: string;
  /** The browser can't draw it (HEIC in most browsers). */
  noPreview: boolean;
  status: Status;
  progress: number;
  uploadToken?: string;
  error?: string;
  /** This photo's own caption (R3.7). */
  caption: string;
}

interface Skipped {
  name: string;
  reason: string;
}

interface Props {
  eventId: string;
  /** Called after photos are added, with the event's new total. */
  onAdded: (total: number) => void;
  onAuthError: (error: unknown) => boolean;
  albumUrl: string | null;
  /** Mark the member's attendance with the first upload that adds a photo (PRD 024, R7.6). */
  attendance?: boolean;
}

const STATUS_TEXT: Record<Status, string> = {
  ready: "Ready",
  uploading: "Uploading",
  uploaded: "Uploaded",
  added: "Added",
  failed: "Failed",
};

let nextId = 0;

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export default function PhotoUploader({
  eventId,
  onAdded,
  onAuthError,
  albumUrl,
  attendance = false,
}: Props) {
  // Once marked, later uploads are plain uploads.
  const [marked, setMarked] = useState<"marked" | "not_recorded" | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [skipped, setSkipped] = useState<Skipped[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [result, setResult] = useState<{ added: number; failed: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const tokens = useRef(
    new TokenKeeper(async () => {
      const { accessToken, expiresAt } = await getPhotoUploadToken(eventId);
      return { accessToken, expiresAt };
    }),
  );

  // Free the previews when the page goes away.
  useEffect(() => () => itemsRef.current.forEach((i) => URL.revokeObjectURL(i.preview)), []);

  // Ask before leaving mid-upload (R4.6).
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  const update = useCallback((id: string, patch: Partial<Item>) => {
    setItems((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }, []);

  const addFiles = useCallback((files: FileList | File[]) => {
    setResult(null);
    setError(null);
    const list = [...files];
    const room =
      PHOTO_LIMITS.maxFiles - itemsRef.current.filter((i) => i.status !== "added").length;
    const added: Item[] = [];
    const skips: Skipped[] = [];
    for (const file of list) {
      const reason = skipReason(file);
      if (reason) skips.push({ name: file.name, reason });
      else if (added.length >= room) {
        skips.push({ name: file.name, reason: `more than ${PHOTO_LIMITS.maxFiles} in one batch` });
      } else {
        added.push({
          id: `p${nextId++}`,
          file,
          mimeType: photoMimeType(file)!,
          preview: URL.createObjectURL(file),
          noPreview: false,
          status: "ready",
          progress: 0,
          caption: "",
        });
      }
    }
    // Photos from the last batch make way for the new ones.
    setItems((current) => {
      current.filter((i) => i.status === "added").forEach((i) => URL.revokeObjectURL(i.preview));
      return [...current.filter((i) => i.status !== "added"), ...added];
    });
    setSkipped(skips);
  }, []);

  const remove = (id: string) => {
    setItems((list) => {
      const item = list.find((i) => i.id === id);
      if (item) URL.revokeObjectURL(item.preview);
      return list.filter((i) => i.id !== id);
    });
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (!busy && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  };

  async function upload() {
    const todo = itemsRef.current.filter((i) => i.status !== "added");
    if (todo.length === 0) return;
    setBusy(true);
    setResult(null);
    setError(null);
    // A retry sends the bytes again (R4.4): upload tokens only work once.
    todo.forEach((i) =>
      update(i.id, { status: "ready", progress: 0, uploadToken: undefined, error: undefined }),
    );

    const uploaded = new Map<string, string>();
    try {
      // Get the first token up front, so a refusal (not started, rate limit) stops here.
      await tokens.current.get();
      await runPool(todo, UPLOAD_CONCURRENCY, async (item) => {
        update(item.id, { status: "uploading", progress: 0 });
        try {
          const uploadToken = await uploadWithRetry(
            item.file,
            item.mimeType,
            tokens.current,
            (progress) => update(item.id, { progress }),
          );
          uploaded.set(item.id, uploadToken);
          update(item.id, { status: "uploaded", progress: 1, uploadToken });
        } catch {
          update(item.id, { status: "failed", error: "Couldn't upload. Check your connection." });
        }
      });

      let response: PhotoCreateResponse | null = null;
      if (uploaded.size > 0) {
        response = await createPhotos({
          eventId,
          note,
          ...(attendance && marked !== "marked" ? { attendance: true } : {}),
          items: todo
            .filter((i) => uploaded.has(i.id))
            .map((i) => ({
              uploadToken: uploaded.get(i.id)!,
              fileName: i.file.name,
              ...(i.caption.trim() ? { caption: i.caption } : {}),
            })),
        });
        const byToken = new Map(response.results.map((r) => [r.uploadToken, r]));
        for (const item of todo) {
          const token = uploaded.get(item.id);
          const r = token ? byToken.get(token) : undefined;
          if (!r) continue;
          update(
            item.id,
            r.ok
              ? { status: "added" }
              : { status: "failed", error: r.message ?? "Google didn't add this photo." },
          );
        }
        if (response.added > 0) onAdded(response.total);
        if (response.attendance) setMarked(response.attendance);
      }
      const added = response?.added ?? 0;
      setResult({ added, failed: todo.length - added });
      if (added > 0 && todo.length - added === 0) setNote("");
    } catch (e) {
      if (onAuthError(e)) return;
      setError(e instanceof Error ? e.message : "Something went wrong. Please try again.");
      todo.forEach((i) => {
        if (!uploaded.has(i.id)) update(i.id, { status: "failed" });
      });
      // Uploaded but not added: mark failed so Retry sends them again.
      uploaded.forEach((_, id) =>
        update(id, { status: "failed", error: "Not added to the album." }),
      );
    } finally {
      setBusy(false);
    }
  }

  const pending = items.filter((i) => i.status !== "added");
  const failedCount = items.filter((i) => i.status === "failed").length;
  const totalBytes = pending.reduce((n, i) => n + i.file.size, 0);
  const doneBytes = pending.reduce((n, i) => n + i.file.size * i.progress, 0);
  const overall = totalBytes ? doneBytes / totalBytes : 0;

  const room = PHOTO_LIMITS.maxFiles - pending.length;
  const dropHandlers = {
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      if (!busy) setDragging(true);
    },
    onDragLeave: (e: DragEvent) => {
      // Moving between cards fires dragleave on the grid; only leaving it counts.
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop,
  };
  const chooseButton = (label: string) => (
    <button
      type="button"
      className="mc-btn mc-btn--primary"
      onClick={() => inputRef.current?.click()}
      disabled={busy}
    >
      {label}
    </button>
  );

  return (
    <section className="mp-uploader" aria-label="Upload photos">
      <input
        ref={inputRef}
        type="file"
        accept={PHOTO_ACCEPT}
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) addFiles(e.target.files);
          e.target.value = "";
        }}
      />
      {items.length === 0 && (
        <div className={`mp-drop${dragging ? " mp-drop--active" : ""}`} {...dropHandlers}>
          <FaCamera className="mp-drop__icon" aria-hidden="true" />
          <p className="mp-drop__text">Drop photos here, or</p>
          {chooseButton("Choose photos")}
          <p className="mp-drop__fine">
            JPEG, PNG, HEIC, WebP, GIF or AVIF · up to {PHOTO_LIMITS.maxFiles} photos, 50 MB each
          </p>
        </div>
      )}

      {skipped.length > 0 && (
        <div className="mc-alert mc-alert--warn" role="status">
          <p>
            Skipped {skipped.length} {skipped.length === 1 ? "file" : "files"}:
          </p>
          <ul className="mp-skipped">
            {skipped.map((s, n) => (
              <li key={`${s.name}-${n}`}>
                {s.name}: {s.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {items.length > 0 && (
        <ul
          className={`mp-grid${dragging ? " mp-grid--dragging" : ""}`}
          aria-label="Chosen photos"
          {...dropHandlers}
        >
          {items.map((item) => (
            <li key={item.id} className={`mp-photo mp-photo--${item.status}`}>
              {item.noPreview ? (
                <div className="mp-photo__placeholder" aria-hidden="true">
                  <FaCamera />
                  <span>{item.mimeType.split("/")[1]?.toUpperCase()}</span>
                </div>
              ) : (
                <img
                  className="mp-photo__img"
                  src={item.preview}
                  alt=""
                  onError={() => update(item.id, { noPreview: true })}
                />
              )}
              <div className="mp-photo__meta">
                <span className="mp-photo__name" title={item.file.name}>
                  {item.file.name}
                </span>
                <span className="mp-photo__status">
                  {STATUS_TEXT[item.status]}
                  {item.status === "uploading" && ` ${Math.round(item.progress * 100)}%`}
                  {item.status === "ready" && ` · ${formatSize(item.file.size)}`}
                </span>
                {item.error && <span className="mp-photo__error">{item.error}</span>}
                {item.status === "added" ? (
                  item.caption.trim() && <span className="mp-photo__caption">{item.caption}</span>
                ) : (
                  <textarea
                    className="mp-photo__caption-input"
                    value={item.caption}
                    onChange={(e) =>
                      update(item.id, {
                        caption: e.target.value.slice(0, PHOTO_LIMITS.captionMax),
                      })
                    }
                    maxLength={PHOTO_LIMITS.captionMax}
                    rows={2}
                    disabled={busy}
                    placeholder="Caption (optional)"
                    aria-label={`Caption for ${item.file.name}`}
                  />
                )}
              </div>
              {(item.status === "uploading" || item.status === "uploaded") && (
                <progress
                  className="mp-photo__progress"
                  value={item.progress}
                  max={1}
                  aria-label={`${item.file.name} upload progress`}
                />
              )}
              {!busy && item.status !== "added" && (
                <button
                  type="button"
                  className="mp-photo__remove"
                  onClick={() => remove(item.id)}
                  aria-label={`Remove ${item.file.name}`}
                >
                  <FaXmark aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
          {room > 0 && (
            <li className={`mp-add${dragging ? " mp-add--active" : ""}`}>
              <FaCamera className="mp-drop__icon" aria-hidden="true" />
              {chooseButton(pending.length > 0 ? "Add more" : "Choose photos")}
              <p className="mp-drop__fine">or drop them here · {room} more, 50 MB each</p>
            </li>
          )}
        </ul>
      )}

      {pending.length > 0 && (
        <div className="mp-submit">
          <label className="mp-note">
            <span className="mp-note__label">Note for all photos (optional)</span>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value.slice(0, PHOTO_LIMITS.noteMax))}
              maxLength={PHOTO_LIMITS.noteMax}
              rows={3}
              disabled={busy}
              placeholder="Who's in the photos, what was happening…"
            />
            <span className="mp-note__count">
              {note.length}/{PHOTO_LIMITS.noteMax}
            </span>
          </label>
          <p className="mp-submit__fine">
            Each photo's description will name the event and you, plus its caption and your note.
          </p>
          {busy && (
            <progress
              className="mp-overall"
              value={overall}
              max={1}
              aria-label="Overall upload progress"
            />
          )}
          <button type="button" className="mc-btn mc-btn--primary" onClick={upload} disabled={busy}>
            {busy
              ? "Uploading…"
              : failedCount > 0
                ? `Retry ${failedCount} failed`
                : `Upload ${pending.length} ${pending.length === 1 ? "photo" : "photos"}`}
          </button>
        </div>
      )}

      <div aria-live="polite">
        {error && (
          <p className="mc-alert mc-alert--error" role="alert">
            {error}
          </p>
        )}
        {attendance && marked === "marked" && (
          <p className="mc-alert mc-alert--ok">
            Your attendance is marked. It counts on your <a href={profileUrl("me")}>profile</a>.
          </p>
        )}
        {attendance && marked === "not_recorded" && result && (
          <p className="mc-alert mc-alert--warn">
            {result.added > 0
              ? "Your photos were added, but your attendance couldn't be recorded. Ask an officer to check it."
              : "No photos were added, so your attendance isn't marked yet. Try again."}
          </p>
        )}
        {result && (
          <p className={`mc-alert mc-alert--${result.failed ? "warn" : "ok"}`}>
            {result.added > 0 &&
              `Added ${result.added} ${result.added === 1 ? "photo" : "photos"} to the album. `}
            {result.failed > 0 &&
              `${result.failed} ${result.failed === 1 ? "photo" : "photos"} didn't upload; retry ${result.failed === 1 ? "it" : "them"} above.`}
            {result.added > 0 && result.failed === 0 && albumUrl && (
              <a href={albumUrl} target="_blank" rel="noopener noreferrer">
                View the album<span className="sr-only"> (opens in new tab)</span>
              </a>
            )}
          </p>
        )}
      </div>
    </section>
  );
}
