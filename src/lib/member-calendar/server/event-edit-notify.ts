/**
 * "Save and notify" (PRD 018, R6): who gets the email, and what it says.
 * Pure, so it's easy to test; the service sends it.
 */
import { escapeHtml } from "../../email";
import { parseEventTitle } from "../chapters";
import type { EventChanges, EventWhen } from "../types";
import type { GoogleEvent } from "./google-api";
import { normalizeEmail } from "./logic";
import { parsePublicDescription } from "./public-events";

const GOING = new Set(["accepted", "tentative"]);

/**
 * Everyone with Yes or Maybe on any of `events`, once each. Never group
 * addresses, the calendar's own accounts, resources, No or no answer (R6.3).
 */
export function notifyRecipients(events: GoogleEvent[], excluded: string[]): string[] {
  const skip = new Set(excluded.map(normalizeEmail));
  const recipients = new Set<string>();
  for (const event of events) {
    for (const attendee of event.attendees ?? []) {
      const email = normalizeEmail(attendee.email);
      if (!email || skip.has(email) || attendee.resource || attendee.organizer) continue;
      if (GOING.has(attendee.responseStatus ?? "")) recipients.add(email);
    }
  }
  return [...recipients].sort();
}

/* --- Formatting ---------------------------------------------------------- */

// The values are Eastern wall-clock times, so format them as UTC to keep them as they are.
const dayFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});
const timeFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  hour: "numeric",
  minute: "2-digit",
});

const asUtc = (local: string) => new Date(`${local.length === 10 ? `${local}T00:00` : local}Z`);

/** "Saturday, January 3, 2027, 6:00 PM – 8:00 PM", in Eastern time. */
export function formatWhen(when: EventWhen): string {
  if (when.allDay) {
    // Google's all-day end date is the day after the last day.
    const last = asUtc(when.endDate);
    last.setUTCDate(last.getUTCDate() - 1);
    const first = asUtc(when.startDate);
    return last.getTime() > first.getTime()
      ? `${dayFormat.format(first)} – ${dayFormat.format(last)} (all day)`
      : `${dayFormat.format(first)} (all day)`;
  }
  const start = asUtc(when.start);
  const end = asUtc(when.end);
  return when.start.slice(0, 10) === when.end.slice(0, 10)
    ? `${dayFormat.format(start)}, ${timeFormat.format(start)} – ${timeFormat.format(end)}`
    : `${dayFormat.format(start)}, ${timeFormat.format(start)} – ${dayFormat.format(end)}, ${timeFormat.format(end)}`;
}

const displayTitle = (raw: string) => parseEventTitle(raw).title;

/** The changes as lines of plain text, old → new where that's short (R6.5). */
export function changeLines(changes: EventChanges): string[] {
  const lines: string[] = [];
  if (changes.title) {
    lines.push(`Title: ${displayTitle(changes.title.from)} → ${displayTitle(changes.title.to)}`);
  }
  if (changes.when) {
    lines.push(`When: ${formatWhen(changes.when.from)} → ${formatWhen(changes.when.to)}`);
  }
  if (changes.location) {
    const from = changes.location.from.trim() || "(none)";
    const to = changes.location.to.trim() || "(none)";
    lines.push(`Where: ${from} → ${to}`);
  }
  // Only the private part: members don't need to hear about the public text (PRD 023, R4.6).
  if (
    changes.description &&
    parsePublicDescription(changes.description.from).privateHtml !==
      parsePublicDescription(changes.description.to).privateHtml
  ) {
    lines.push("The description was updated.");
  }
  if (changes.image) {
    lines.push(changes.image.to === "remove" ? "The image was removed." : "The image was updated.");
  }
  return lines;
}

/** The email for one person (R6.5). Every value is escaped. */
export function notifyEmail(input: {
  changes: EventChanges;
  /** The event as saved. */
  title: string;
  when: EventWhen | null;
  location: string;
  url: string;
  series: boolean;
}): { subject: string; html: string } {
  const title = displayTitle(input.title);
  const subject = `Event updated: ${title}`.replace(/[\r\n]+/g, " ");
  const details = [
    input.when ? `<li><strong>When:</strong> ${escapeHtml(formatWhen(input.when))}</li>` : "",
    input.location ? `<li><strong>Where:</strong> ${escapeHtml(input.location)}</li>` : "",
  ].filter(Boolean);
  const html = [
    `<p>An event you're going to has changed: <strong>${escapeHtml(title)}</strong>` +
      (input.series ? " (every event in the series)" : "") +
      ".</p>",
    "<ul>",
    ...changeLines(input.changes).map((line) => `<li>${escapeHtml(line)}</li>`),
    "</ul>",
    ...(details.length ? ["<p>Now:</p>", "<ul>", ...details, "</ul>"] : []),
    `<p><a href="${escapeHtml(input.url)}">See the event on the member calendar</a>.</p>`,
    "<p>You're getting this because you said Yes or Maybe. Reply to reach the officers.</p>",
  ].join("\n");
  return { subject, html };
}
