import { describe, expect, it } from "vitest";
import { matchesSearch } from "../src/lib/member-calendar/filters";
import { buildEventPatch, findConflicts } from "../src/lib/member-calendar/server/event-edit";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";
import { normalizeEvent } from "../src/lib/member-calendar/server/logic";
import { eventDescription } from "../src/lib/member-calendar/event-draft";
import {
  composeDescription,
  formatPublicTimes,
  parsePublicTimes,
} from "../src/lib/member-calendar/public-events";
import { parsePublicDescription as parse } from "../src/lib/member-calendar/server/public-events";

/** The sanitizer writes `<br />`; these tests compare with `<br>`. */
function parsePublicDescription(...args: Parameters<typeof parse>) {
  const parts = parse(...args);
  const norm = (html: string) => html.replace(/<br \/>/g, "<br>");
  return { ...parts, privateHtml: norm(parts.privateHtml), publicHtml: norm(parts.publicHtml) };
}

describe("parsePublicDescription (PRD 023, R2)", () => {
  it("reads the layout the site writes", () => {
    const html =
      "Meet at the shop at 8.<br><br>#public<br>Public times: 10:00 AM - 2:00 PM<br><br>----------<br><br>Come see the <b>Ecto</b>!";
    expect(parsePublicDescription(html)).toEqual({
      isPublic: true,
      privateHtml: "Meet at the shop at 8.",
      publicHtml: "Come see the <b>Ecto</b>!",
      publicTimes: { start: "10:00", end: "14:00" },
      invalidTimes: null,
    });
  });

  it("leaves descriptions without the marker alone", () => {
    expect(parsePublicDescription("Just members.<br>Bring water.")).toEqual({
      isPublic: false,
      privateHtml: "Just members.<br>Bring water.",
      publicHtml: "",
      publicTimes: null,
      invalidTimes: null,
    });
    expect(parsePublicDescription(undefined).isPublic).toBe(false);
  });

  it("only counts #public on a line of its own, in any case", () => {
    expect(parsePublicDescription("Not #public yet.").isPublic).toBe(false);
    expect(parsePublicDescription("Notes<br>  #PUBLIC  <br>---<br>Hi").isPublic).toBe(true);
    expect(parsePublicDescription("#public").isPublic).toBe(true);
  });

  it("reads plain text from Google, with newlines", () => {
    const parts = parsePublicDescription("Private\n\n#public\n\n---\n\nPublic text");
    expect(parts.privateHtml).toBe("Private");
    expect(parts.publicHtml).toBe("Public text");
  });

  it("treats text between the marker and divider as public, so the divider is optional", () => {
    expect(parsePublicDescription("Private<br>#public<br>Hello public").publicHtml).toBe(
      "Hello public",
    );
    expect(parsePublicDescription("Private<br>#public<br>Hi<br>-----<br>there").publicHtml).toBe(
      "Hi<br>there",
    );
    expect(parsePublicDescription("Private<br>#public").publicHtml).toBe("");
  });

  it("reads paragraphs and a leftover <hr> as lines", () => {
    const parts = parsePublicDescription(
      "<p>Private</p><p>#public</p><hr><p>Public <i>words</i></p>",
    );
    expect(parts.isPublic).toBe(true);
    expect(parts.privateHtml).toBe("<p>Private</p>");
    expect(parts.publicHtml).toBe("<p>Public <i>words</i></p>");
  });

  it("closes tags the cut leaves open", () => {
    const parts = parsePublicDescription("<b>Private<br>#public<br>---<br>Public</b>");
    expect(parts.privateHtml).toBe("<b>Private</b>");
    expect(parts.publicHtml).toBe("Public");
  });

  it("reports public times it can't read, and doesn't use them", () => {
    const parts = parsePublicDescription("#public<br>Public times: whenever<br>---<br>Hi");
    expect(parts.publicTimes).toBeNull();
    expect(parts.invalidTimes).toBe("whenever");
    expect(parts.publicHtml).toBe("Hi");
  });

  it("never marks an Interest event public, but keeps its parts (R4.10)", () => {
    const parts = parsePublicDescription("Private<br>#public<br>---<br>Hi", { interest: true });
    expect(parts.isPublic).toBe(false);
    expect(parts.privateHtml).toBe("Private");
    expect(parts.publicHtml).toBe("Hi");
  });

  it("round-trips what composeDescription writes", () => {
    for (const parts of [
      {
        isPublic: true,
        privateHtml: "Meet at 8.<br>Bring a pack.",
        publicHtml: "Come say hi!",
        publicTimes: { start: "10:00", end: "14:00" },
      },
      { isPublic: true, privateHtml: "", publicHtml: "Only public", publicTimes: null },
      { isPublic: true, privateHtml: "Private only", publicHtml: "", publicTimes: null },
    ]) {
      expect(parsePublicDescription(composeDescription(parts))).toEqual({
        ...parts,
        invalidTimes: null,
      });
    }
  });
});

describe("composeDescription (R2.2)", () => {
  it("writes the marker, times, divider and public text", () => {
    expect(
      composeDescription({
        isPublic: true,
        privateHtml: "Private",
        publicHtml: "Public",
        publicTimes: { start: "09:30", end: "13:00" },
      }),
    ).toBe(
      "Private<br><br>#public<br>Public times: 9:30 AM - 1:00 PM<br><br>----------<br><br>Public",
    );
  });

  it("writes only the private part when the event isn't public", () => {
    expect(
      composeDescription({
        isPublic: false,
        privateHtml: " Private ",
        publicHtml: "dropped",
        publicTimes: null,
      }),
    ).toBe("Private");
  });
});

describe("parsePublicTimes (R2.3)", () => {
  it.each([
    ["10:00 AM - 2:00 PM", "10:00", "14:00"],
    ["10am-2pm", "10:00", "14:00"],
    ["10 – 2pm", "10:00", "14:00"],
    ["1-3pm", "13:00", "15:00"],
    ["9:30 a.m. to 12 p.m.", "09:30", "12:00"],
    ["12am - 1am", "00:00", "01:00"],
    ["14:00 - 18:30", "14:00", "18:30"],
    ["8pm-1am", "20:00", "01:00"],
  ])("reads %s", (text, start, end) => {
    expect(parsePublicTimes(text)).toEqual({ start, end });
  });

  it.each(["", "10am", "noon - 2pm", "13pm - 2pm", "10:75 - 11", "2pm - 2pm", "1-2-3"])(
    "rejects %s",
    (text) => {
      expect(parsePublicTimes(text)).toBeNull();
    },
  );

  it("formats times as the site writes them", () => {
    expect(formatPublicTimes({ start: "00:15", end: "12:00" })).toBe("12:15 AM - 12:00 PM");
  });
});

describe("the public block in the feed, search and saves (R2.6)", () => {
  const CAL = "cal@group.calendar.google.com";
  const PUBLIC_DESCRIPTION =
    "Meet at 8.<br><br>#public<br>Public times: 10am - 2pm<br><br>---<br><br>Come say hi!";
  const google = (overrides: Partial<GoogleEvent> = {}): GoogleEvent => ({
    id: "e1",
    etag: '"1"',
    summary: "RVA - Picnic",
    description: PUBLIC_DESCRIPTION,
    start: { dateTime: "2027-01-03T08:00:00-05:00" },
    end: { dateTime: "2027-01-03T16:00:00-05:00" },
    organizer: { email: CAL },
    ...overrides,
  });
  const feed = (event: GoogleEvent) =>
    normalizeEvent(event, { calendarId: CAL, viewerEmail: "me@gmail.com", storedNames: new Map() });

  it("splits the description, so the dialog shows only the private part", () => {
    const event = feed(google());
    expect(event.descriptionHtml).toBe("Meet at 8.");
    expect(event.isPublic).toBe(true);
    expect(event.publicDescriptionHtml).toBe("Come say hi!");
    expect(event.publicTimes).toEqual({ start: "10:00", end: "14:00" });
  });

  it("never shows an Interest event as public", () => {
    const event = feed(google({ summary: "Interest - RVA - Picnic" }));
    expect(event.isPublic).toBe(false);
    expect(event.publicDescriptionHtml).toBeNull();
    expect(event.publicTimes).toBeNull();
    expect(event.descriptionHtml).toBe("Meet at 8.");
  });

  it("leaves ordinary events as they were", () => {
    const event = feed(google({ description: "Just <b>members</b>." }));
    expect(event).toMatchObject({
      descriptionHtml: "Just <b>members</b>.",
      isPublic: false,
      publicDescriptionHtml: null,
      publicTimes: null,
    });
    expect(feed(google({ description: undefined })).descriptionHtml).toBeNull();
  });

  it("searches the public description too", () => {
    expect(matchesSearch(feed(google()), "say hi")).toBe(true);
  });

  it("checks conflicts against the whole description, as the editor builds it (R4.3)", () => {
    const from = eventDescription(feed(google()));
    expect(findConflicts(google(), { description: { from, to: "x" } })).toEqual([]);
    expect(findConflicts(google(), { description: { from: "Meet at 8.", to: "x" } })).toEqual([
      "description",
    ]);
  });

  it("leaves an Interest event's hand-typed block out of the conflict check (R2.7)", () => {
    const event = google({ summary: "Interest - RVA - Picnic" });
    const from = eventDescription(feed(event));
    expect(from).toBe("Meet at 8.");
    expect(findConflicts(event, { description: { from, to: "x" } })).toEqual([]);
  });

  it("saves the description the editor sends, public block included", () => {
    const to = composeDescription({
      isPublic: true,
      privateHtml: "Meet at 7.",
      publicHtml: "Come say hi!",
      publicTimes: { start: "10:00", end: "14:00" },
    });
    const body = buildEventPatch({ description: { from: "", to } }, google());
    expect(parsePublicDescription(body.description as string)).toMatchObject({
      isPublic: true,
      privateHtml: "Meet at 7.",
      publicHtml: "Come say hi!",
      publicTimes: { start: "10:00", end: "14:00" },
    });
  });

  it("writes only the private part for events that aren't public", () => {
    const body = buildEventPatch(
      { description: { from: "Old", to: "New <b>text</b>" } },
      google({ description: "Old" }),
    );
    expect(body.description).toBe("New <b>text</b>");
  });
});
