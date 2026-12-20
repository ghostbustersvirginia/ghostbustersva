/**
 * The location field (PRD 018, R2; PRD 020). Free text, with Google place
 * suggestions as the editor types: choosing one fills in the venue's name and
 * address. Without a Maps key, or if Google can't be reached, it's a plain
 * text field.
 */
/// <reference types="google.maps" />
import { PUBLIC_GOOGLE_MAPS_BROWSER_KEY } from "astro:env/client";
import { useEffect, useId, useRef, useState } from "react";
import { MAX_LOCATION_LENGTH } from "../../../lib/member-calendar/event-draft";
import { venueLocation } from "../../../lib/member-calendar/venue";
import { loadGoogleMaps } from "../google-maps";

interface Props {
  value: string;
  problem?: string;
  conflict: boolean;
  onChange: (location: string) => void;
}

interface Suggestion {
  key: string;
  main: string;
  secondary: string;
  prediction: google.maps.places.PlacePrediction;
}

/** Wait this long after typing stops before asking Google (R1.2). */
const DEBOUNCE_MS = 250;
const MIN_CHARS = 3;
/** Prefer places in and around Virginia, without excluding the rest (R1.3). */
const VIRGINIA: google.maps.LatLngBoundsLiteral = {
  north: 39.6,
  south: 36.4,
  east: -75.1,
  west: -83.8,
};

type Places = google.maps.PlacesLibrary;
let placesLoading: Promise<Places> | null = null;

function loadPlaces(apiKey: string): Promise<Places> {
  placesLoading ??= loadGoogleMaps(apiKey)
    .then((maps) => maps.importLibrary("places") as Promise<Places>)
    .catch((error: unknown) => {
      placesLoading = null;
      throw error;
    });
  return placesLoading;
}

export default function EditableLocation({ value, problem, conflict, onChange }: Props) {
  const id = useId();
  const apiKey = PUBLIC_GOOGLE_MAPS_BROWSER_KEY;
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [choosing, setChoosing] = useState(false);
  const places = useRef<Places | null>(null);
  const session = useRef<google.maps.places.AutocompleteSessionToken | null>(null);
  /** Text the editor typed; suggestions are only looked up for typing (R1.1). */
  const typed = useRef<string | null>(null);
  const request = useRef(0);

  // Look up suggestions for what the editor typed, after a pause.
  useEffect(() => {
    const query = typed.current?.trim() ?? "";
    if (!apiKey || typed.current !== value || query.length < MIN_CHARS) {
      setSuggestions([]);
      return;
    }
    const n = ++request.current;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          places.current ??= await loadPlaces(apiKey);
          const { AutocompleteSessionToken, AutocompleteSuggestion } = places.current;
          session.current ??= new AutocompleteSessionToken();
          const result = await AutocompleteSuggestion.fetchAutocompleteSuggestions({
            input: query,
            sessionToken: session.current,
            includedRegionCodes: ["us"],
            locationBias: VIRGINIA,
          });
          if (n !== request.current) return;
          const list = result.suggestions.flatMap((s) => {
            const p = s.placePrediction;
            if (!p) return [];
            return [
              {
                key: p.placeId,
                main: p.mainText?.text ?? p.text.text,
                secondary: p.secondaryText?.text ?? "",
                prediction: p,
              },
            ];
          });
          setSuggestions(list);
          setActive(-1);
          setOpen(list.length > 0);
        } catch {
          // No suggestions; the field still takes free text (R1.5).
          if (n === request.current) setSuggestions([]);
        }
      })();
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [apiKey, value]);

  function close() {
    request.current++;
    setOpen(false);
    setActive(-1);
  }

  async function choose(suggestion: Suggestion) {
    close();
    typed.current = null;
    setSuggestions([]);
    setChoosing(true);
    let text: string | null = null;
    try {
      const place = suggestion.prediction.toPlace();
      await place.fetchFields({ fields: ["displayName", "formattedAddress", "types"] });
      text = venueLocation({
        name: place.displayName ?? null,
        address: place.formattedAddress ?? null,
        types: place.types ?? [],
      });
    } catch {
      // Fall back to the suggestion's own text.
    } finally {
      // Choosing a place ends Google's billing session.
      session.current = null;
      setChoosing(false);
    }
    text ??= [suggestion.main, suggestion.secondary].filter(Boolean).join(", ");
    onChange(text.slice(0, MAX_LOCATION_LENGTH));
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open || suggestions.length === 0) {
      if (e.key === "ArrowDown" && suggestions.length > 0) {
        e.preventDefault();
        setOpen(true);
        setActive(0);
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % suggestions.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      void choose(suggestions[active]);
    } else if (e.key === "Escape") {
      // Closes the list without closing the dialog (R1.4).
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }

  const listId = `${id}-places`;
  const expanded = open && suggestions.length > 0;
  const describedBy =
    [problem ? `${id}-problem` : null, apiKey ? `${id}-hint` : null].filter(Boolean).join(" ") ||
    undefined;

  return (
    <div className="mc-edit-field mc-place">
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
        role={apiKey ? "combobox" : undefined}
        aria-autocomplete={apiKey ? "list" : undefined}
        aria-expanded={apiKey ? expanded : undefined}
        aria-controls={apiKey ? listId : undefined}
        aria-activedescendant={expanded && active >= 0 ? `${listId}-${active}` : undefined}
        aria-busy={choosing || undefined}
        aria-invalid={Boolean(problem)}
        aria-describedby={describedBy}
        onChange={(e) => {
          typed.current = e.target.value;
          onChange(e.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={close}
      />
      {apiKey && (
        <div
          className="mc-place__list"
          hidden={!expanded}
          // Keep focus in the field while picking with the mouse.
          onMouseDown={(e) => e.preventDefault()}
        >
          <ul id={listId} role="listbox" aria-label="Places">
            {suggestions.map((s, i) => (
              <li
                key={s.key}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`mc-place__option${i === active ? " is-active" : ""}`}
                onMouseEnter={() => setActive(i)}
                onClick={() => void choose(s)}
              >
                <span className="mc-place__main">{s.main}</span>
                {s.secondary && <span className="mc-place__secondary">{s.secondary}</span>}
              </li>
            ))}
          </ul>
          <p className="mc-place__credit">Powered by Google</p>
        </div>
      )}
      {apiKey && (
        <p id={`${id}-hint`} className="mc-edit-hint">
          Pick a place from the list to add its full address, or type anything, such as
          &ldquo;Discord&rdquo;.
        </p>
      )}
      <p className="sr-only" aria-live="polite">
        {expanded
          ? `${suggestions.length} place${suggestions.length === 1 ? "" : "s"} found. Use the arrow keys to choose.`
          : ""}
      </p>
      {problem && (
        <p id={`${id}-problem`} className="mc-edit-problem">
          {problem}
        </p>
      )}
    </div>
  );
}
