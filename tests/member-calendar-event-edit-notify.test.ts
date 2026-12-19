/** PRD 018, R6: "Save and notify" recipients and the email. */
import { describe, expect, it } from "vitest";
import {
  changeLines,
  formatWhen,
  notifyEmail,
  notifyRecipients,
} from "../src/lib/member-calendar/server/event-edit-notify";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";

const GROUPS = ["all-members@ghostbustersva.com", "officers@ghostbustersva.com"];

const event = (id: string, attendees: GoogleEvent["attendees"]): GoogleEvent => ({ id, attendees });

describe("notifyRecipients (R6.3)", () => {
  it("emails Yes and Maybe once each, never groups, No, no answer, rooms or the organizer", () => {
    const one = event("a", [
      { email: "Yes@gmail.com", responseStatus: "accepted" },
      { email: "maybe@gmail.com", responseStatus: "tentative" },
      { email: "no@gmail.com", responseStatus: "declined" },
      { email: "quiet@gmail.com", responseStatus: "needsAction" },
      { email: "ALL-MEMBERS@ghostbustersva.com", responseStatus: "accepted" },
      { email: "room@resource.calendar.google.com", responseStatus: "accepted", resource: true },
      {
        email: "calendar-automation@ghostbustersva.com",
        responseStatus: "accepted",
        organizer: true,
      },
    ]);
    const two = event("b", [
      { email: "yes@gmail.com", responseStatus: "tentative" },
      { email: "later@gmail.com", responseStatus: "accepted" },
    ]);
    expect(notifyRecipients([one, two], GROUPS)).toEqual([
      "later@gmail.com",
      "maybe@gmail.com",
      "yes@gmail.com",
    ]);
  });

  it("is empty with no one going", () => {
    expect(notifyRecipients([event("a", undefined)], GROUPS)).toEqual([]);
  });
});

describe("the email (R6.5)", () => {
  it("formats dates and times as Eastern wall-clock values", () => {
    expect(formatWhen({ allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:30" })).toBe(
      "Sunday, January 3, 2027, 6:00 PM – 8:30 PM",
    );
    expect(formatWhen({ allDay: true, startDate: "2027-01-03", endDate: "2027-01-04" })).toBe(
      "Sunday, January 3, 2027 (all day)",
    );
    expect(formatWhen({ allDay: true, startDate: "2027-01-03", endDate: "2027-01-06" })).toBe(
      "Sunday, January 3, 2027 – Tuesday, January 5, 2027 (all day)",
    );
  });

  it("lists what changed, old to new", () => {
    expect(
      changeLines({
        title: { from: "RVA - Picnic", to: "RVA - Cookout" },
        when: {
          from: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
          to: { allDay: false, start: "2027-01-04T17:00", end: "2027-01-04T19:00" },
        },
        location: { from: "", to: "Byrd Park" },
        description: { from: "a", to: "b" },
        image: { from: null, to: "set" },
      }),
    ).toEqual([
      "Title: Picnic → Cookout",
      "When: Sunday, January 3, 2027, 6:00 PM – 8:00 PM → Monday, January 4, 2027, 5:00 PM – 7:00 PM",
      "Where: (none) → Byrd Park",
      "The description was updated.",
      "The image was updated.",
    ]);
  });

  it("escapes every value and keeps the subject on one line", () => {
    const { subject, html } = notifyEmail({
      changes: { location: { from: "<b>Old</b>", to: 'A & "B"' } },
      title: "RVA - Pizza <script>\nnight",
      when: { allDay: false, start: "2027-01-03T18:00", end: "2027-01-03T20:00" },
      location: 'A & "B"',
      url: "https://ghostbustersva.com/members/calendar?event=e1&x=<y>",
      series: false,
    });
    expect(subject).toBe("Event updated: Pizza <script> night");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>Old</b>");
    expect(html).toContain("Pizza &lt;script&gt;");
    expect(html).toContain("A &amp; &quot;B&quot;");
    expect(html).toContain(
      'href="https://ghostbustersva.com/members/calendar?event=e1&amp;x=&lt;y&gt;"',
    );
  });
});
