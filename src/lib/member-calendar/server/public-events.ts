/**
 * Public events (PRD 023, R2): reading the description format.
 *
 * Descriptions are HTML from Google (or plain text, which sanitizeDescription
 * turns into <br> lines). The text is split into lines at <br>, <p>, <div>,
 * <li> and <hr> boundaries; the marker, times and divider are whole lines.
 * Each part is cut from the sanitized HTML and sanitized again, which closes
 * any tags the cut left open.
 */
import {
  parsePublicTimes,
  PUBLIC_DIVIDER,
  PUBLIC_MARKER,
  PUBLIC_TIMES_LABEL,
  type PublicParts,
} from "../public-events";
import { sanitizeDescription } from "./logic";

interface Line {
  /** Offsets of the line's HTML in the sanitized description. */
  start: number;
  end: number;
  text: string;
}

const BOUNDARY = /<br\s*\/?>|<\/?(?:p|div|li|ul|ol)\b[^>]*>/gi;

function textOf(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .trim();
}

function linesOf(html: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (const match of html.matchAll(BOUNDARY)) {
    lines.push({ start, end: match.index, text: textOf(html.slice(start, match.index)) });
    start = match.index + match[0].length;
  }
  lines.push({ start, end: html.length, text: textOf(html.slice(start)) });
  return lines;
}

const isMarker = (line: Line) => line.text.toLowerCase() === PUBLIC_MARKER;
const isDivider = (line: Line) => /^-{3,}$/.test(line.text);
const timesValue = (line: Line) => {
  const label = PUBLIC_TIMES_LABEL.toLowerCase();
  return line.text.toLowerCase().startsWith(label) ? line.text.slice(label.length).trim() : null;
};

const EMPTY = String.raw`(?:\s|&nbsp;|<br\s*\/?>|<(?:p|div)>\s*(?:<br\s*\/?>)?\s*<\/(?:p|div)>)`;
/** Empty lines at the start, after any opening tags. */
const LEADING = new RegExp(String.raw`^((?:<(?:b|strong|i|em|u|span)>)*)${EMPTY}+`, "i");
/** Empty lines at the end, before any closing tags. */
const TRAILING = new RegExp(String.raw`${EMPTY}+((?:<\/(?:b|strong|i|em|u|span)>)*)$`, "i");

/** Sanitizes a cut piece and drops the empty lines at either end. */
function clean(html: string): string {
  let text = sanitizeDescription(html) ?? "";
  for (let previous = ""; previous !== text;) {
    previous = text;
    text = text.replace(LEADING, "$1").replace(TRAILING, "$1").trim();
  }
  return sanitizeDescription(text) ?? "";
}

/**
 * Splits a description into its private and public parts (R2.3). `interest`
 * events are never public (R4.10): the parts are still returned, so editing
 * keeps a hand-typed public block, but `isPublic` is false.
 */
export function parsePublicDescription(
  description: string | undefined | null,
  options: { interest?: boolean } = {},
): PublicParts & { invalidTimes: string | null } {
  // The sanitizer drops <hr>, so a leftover rule becomes a divider line first (R2.3).
  const source = (description ?? "").replace(/<hr\b[^>]*>/gi, `<br>${PUBLIC_DIVIDER}<br>`);
  const html = sanitizeDescription(source) ?? "";
  const none = { isPublic: false, privateHtml: html, publicHtml: "", publicTimes: null };
  if (!html) return { ...none, invalidTimes: null };

  const lines = linesOf(html);
  const markerIndex = lines.findIndex(isMarker);
  if (markerIndex < 0) return { ...none, invalidTimes: null };

  // Lines between the marker and the first divider; then everything after it.
  const rest = lines.slice(markerIndex + 1);
  const dividerOffset = rest.findIndex(isDivider);
  const head = dividerOffset < 0 ? rest : rest.slice(0, dividerOffset);
  const tailStart = dividerOffset < 0 ? undefined : rest[dividerOffset + 1]?.start;

  let publicTimes = null;
  let invalidTimes: string | null = null;
  const headHtml: string[] = [];
  for (const line of head) {
    const value = timesValue(line);
    if (value !== null && publicTimes === null && invalidTimes === null) {
      publicTimes = parsePublicTimes(value);
      if (!publicTimes) invalidTimes = value;
      continue;
    }
    if (line.text) headHtml.push(html.slice(line.start, line.end));
  }

  const tailHtml = tailStart === undefined ? "" : html.slice(tailStart);
  const publicHtml = clean([...headHtml, tailHtml].filter(Boolean).join("<br>"));
  return {
    isPublic: !options.interest,
    privateHtml: clean(html.slice(0, lines[markerIndex].start)),
    publicHtml,
    publicTimes,
    invalidTimes,
  };
}
