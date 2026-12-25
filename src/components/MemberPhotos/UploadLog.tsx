/** Organizers: who uploaded what for this event (PRD 021, R6.5), 100 batches a page (PRD 022, R3.3). */
import type { PhotoUploadLogEntry } from "../../lib/member-calendar/photos";

const when = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "America/New_York",
});

interface Props {
  entries: PhotoUploadLogEntry[];
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onShowOlder?: () => void;
}

export default function UploadLog({ entries, hasOlder, loadingOlder, onShowOlder }: Props) {
  return (
    <section className="mp-log" aria-labelledby="mp-log-title">
      <h3 id="mp-log-title" className="mp-log__title">
        Uploads <span className="mp-log__badge">Organizers</span>
      </h3>
      {entries.length === 0 ? (
        <p className="mc-panel__text">Nobody has uploaded photos for this event yet.</p>
      ) : (
        <ol className="mp-log__list">
          {entries.map((entry, n) => (
            <li key={entry.id ?? `${entry.at}-${n}`} className="mp-log__entry">
              <p className="mp-log__head">
                <strong>{entry.name}</strong> <span className="mp-log__email">{entry.email}</span>
                <span className="mp-log__when">{when.format(new Date(entry.at))}</span>
              </p>
              <p className="mp-log__count">
                {entry.photos.length} {entry.photos.length === 1 ? "photo" : "photos"}
                {entry.failed > 0 && `, ${entry.failed} failed`}
              </p>
              {entry.note && <p className="mp-log__note">“{entry.note}”</p>}
              <ul className="mp-log__photos">
                {entry.photos.map((photo, i) =>
                  photo.productUrl ? (
                    <li key={photo.mediaItemId || i}>
                      <a href={photo.productUrl} target="_blank" rel="noopener noreferrer">
                        {photo.fileName}
                        <span className="sr-only"> (opens Google Photos in a new tab)</span>
                      </a>
                      {photo.caption && <span className="mp-log__caption">: {photo.caption}</span>}
                    </li>
                  ) : (
                    <li key={photo.mediaItemId || i}>
                      {photo.fileName}
                      {photo.caption && <span className="mp-log__caption">: {photo.caption}</span>}
                    </li>
                  ),
                )}
              </ul>
            </li>
          ))}
        </ol>
      )}
      {hasOlder && onShowOlder && (
        <button
          type="button"
          className="mc-btn mc-btn--ghost mp-log__more"
          onClick={onShowOlder}
          disabled={loadingOlder}
        >
          {loadingOlder ? "Loading…" : "Show older uploads"}
        </button>
      )}
    </section>
  );
}
