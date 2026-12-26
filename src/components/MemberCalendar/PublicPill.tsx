/**
 * The Public pill (PRD 023, R3). In the event dialog it's a button: hover or
 * focus shows the public times and description, and a click or tap pins it
 * open until the next click, Escape, or a click outside. Elsewhere it's only
 * a marker.
 */
import { useEffect, useId, useRef, useState } from "react";
import { formatTimeOfDay } from "../../lib/member-calendar/public-events";
import type { CalendarEvent } from "../../lib/member-calendar/types";

type PublicInfo = Pick<CalendarEvent, "publicDescriptionHtml" | "publicTimes">;

export function PublicChip({ small = false }: { small?: boolean }) {
  return (
    <span
      className={`mc-chip mc-chip--public${small ? " mc-chip--small" : ""}`}
      title="Public event"
    >
      Public
    </span>
  );
}

export function PublicMarker() {
  return (
    <span className="mc-event__public" title="Public event">
      Public
    </span>
  );
}

export default function PublicPill({ event }: { event: PublicInfo }) {
  const popoverId = useId();
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const open = pinned || hovered || focused;

  // Escape and outside clicks close a pinned popover. Capture phase, so Escape
  // closes this before the dialog sees it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setPinned(false);
      setHovered(false);
      setFocused(false);
    };
    const onPointer = (e: PointerEvent) => {
      if (!wrapperRef.current?.contains(e.target as Node)) setPinned(false);
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
    };
  }, [open]);

  const times = event.publicTimes;
  return (
    <span
      ref={wrapperRef}
      className="mc-public"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        className="mc-chip mc-chip--public mc-public__button"
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => {
          setPinned((was) => !was);
          // A tap fires focus too; let the click decide.
          setFocused(false);
        }}
        onFocus={(e) => {
          // Keyboard focus only: a pointer press is handled by the click.
          if (e.currentTarget.matches(":focus-visible")) setFocused(true);
        }}
        onBlur={() => setFocused(false)}
      >
        Public
      </button>
      <div
        id={popoverId}
        className="mc-public__popover"
        role="region"
        aria-label="Public details"
        hidden={!open}
      >
        {times && (
          <p className="mc-public__times">
            Public: {formatTimeOfDay(times.start)} – {formatTimeOfDay(times.end)}
          </p>
        )}
        {event.publicDescriptionHtml ? (
          <div
            className="mc-public__description"
            // Sanitized server-side with the description allowlist (PRD 023, R2.4).
            dangerouslySetInnerHTML={{ __html: event.publicDescriptionHtml }}
          />
        ) : (
          <p className="mc-public__empty">
            No public description. The public sees the title, time and place.
          </p>
        )}
      </div>
    </span>
  );
}
