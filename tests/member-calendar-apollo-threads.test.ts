import { describe, expect, it } from "vitest";
import {
  discordThreadIdsIn,
  movedNotice,
  planApolloSeries,
} from "../src/lib/member-calendar/server/apollo-threads";
import type { GoogleEvent } from "../src/lib/member-calendar/server/google-api";

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const POST = "333333333333333333";
const OTHER_POST = "444444444444444444";
const CALENDAR = "events@group.calendar.google.com";
const GROUPS = ["all-members@ghostbustersva.com"];
const options = { guildId: GUILD, calendarId: CALENDAR, excluded: GROUPS };

const postLink = (id = POST) => `https://discord.com/channels/${GUILD}/${CHANNEL}/${id}`;

describe("discordThreadIdsIn", () => {
  it("takes the message ID from a message link, since Apollo's thread shares it", () => {
    expect(discordThreadIdsIn(`Apollo: ${postLink()}`, GUILD)).toEqual([POST]);
  });

  it("takes the channel ID from a direct thread link", () => {
    expect(discordThreadIdsIn(`https://discord.com/channels/${GUILD}/${POST}`, GUILD)).toEqual([
      POST,
    ]);
  });

  it("accepts ptb, canary and discordapp.com links", () => {
    const text = [
      `https://ptb.discord.com/channels/${GUILD}/${CHANNEL}/${POST}`,
      `https://canary.discordapp.com/channels/${GUILD}/${CHANNEL}/${OTHER_POST}`,
    ].join(" ");
    expect(discordThreadIdsIn(text, GUILD)).toEqual([POST, OTHER_POST]);
  });

  it("dedupes a link repeated in an HTML anchor", () => {
    const html = `<a href="${postLink()}">${postLink()}</a>`;
    expect(discordThreadIdsIn(html, GUILD)).toEqual([POST]);
  });

  it("ignores links into other servers and non-Discord links", () => {
    const text = `https://discord.com/channels/999999999999999999/${CHANNEL}/${POST} https://example.com/channels/${GUILD}/${CHANNEL}/${POST}`;
    expect(discordThreadIdsIn(text, GUILD)).toEqual([]);
  });

  it("handles a missing description", () => {
    expect(discordThreadIdsIn(undefined, GUILD)).toEqual([]);
  });
});

function event(overrides: Partial<GoogleEvent>): GoogleEvent {
  return { id: "evt", summary: "Ghost Hunt", status: "confirmed", ...overrides };
}

describe("planApolloSeries", () => {
  it("keeps only series that link to a thread", () => {
    const plans = planApolloSeries(
      [
        event({ id: "a", description: postLink() }),
        event({ id: "b", description: "No link here" }),
      ],
      options,
    );
    expect(plans.map((p) => p.key)).toEqual(["a"]);
  });

  it("groups a series' instances under the master and merges their Yes/Maybe RSVPs", () => {
    const plans = planApolloSeries(
      [
        event({
          id: "m_1",
          recurringEventId: "m",
          description: postLink(),
          attendees: [{ email: "Ann@Example.com", responseStatus: "accepted" }],
        }),
        event({
          id: "m_2",
          recurringEventId: "m",
          description: postLink(),
          attendees: [
            { email: "ann@example.com", responseStatus: "tentative" },
            { email: "bob@example.com", responseStatus: "tentative" },
          ],
        }),
      ],
      options,
    );
    expect(plans).toEqual([
      {
        key: "m",
        title: "Ghost Hunt",
        threadIds: [POST],
        members: ["ann@example.com", "bob@example.com"],
      },
    ]);
  });

  it("leaves out No, awaiting-response, groups and the calendar itself", () => {
    const [plan] = planApolloSeries(
      [
        event({
          description: postLink(),
          attendees: [
            { email: "no@example.com", responseStatus: "declined" },
            { email: "later@example.com", responseStatus: "needsAction" },
            { email: GROUPS[0], responseStatus: "accepted" },
            { email: CALENDAR, responseStatus: "accepted" },
            { email: "yes@example.com", responseStatus: "accepted" },
          ],
        }),
      ],
      options,
    );
    expect(plan.members).toEqual(["yes@example.com"]);
  });

  it("reports every distinct thread when instances link to different posts", () => {
    const [plan] = planApolloSeries(
      [
        event({ id: "m_1", recurringEventId: "m", description: postLink() }),
        event({ id: "m_2", recurringEventId: "m", description: postLink(OTHER_POST) }),
      ],
      options,
    );
    expect(plan.threadIds).toEqual([POST, OTHER_POST]);
  });

  it("skips cancelled instances", () => {
    expect(
      planApolloSeries([event({ status: "cancelled", description: postLink() })], options),
    ).toEqual([]);
  });
});

describe("movedNotice", () => {
  it("mentions the new thread as a channel link", () => {
    expect(movedNotice(POST)).toContain(`<#${POST}>`);
  });
});
