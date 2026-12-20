/** PRD 020, R2: the location text saved for a chosen place. */
import { describe, expect, it } from "vitest";
import { venueLocation } from "../src/lib/member-calendar/venue";

describe("venueLocation", () => {
  it("puts the venue's name before its address, without the country", () => {
    expect(
      venueLocation({
        name: "Maymont",
        address: "1700 Hampton St, Richmond, VA 23220, USA",
        types: ["park", "point_of_interest", "establishment"],
      }),
    ).toBe("Maymont, 1700 Hampton St, Richmond, VA 23220");
  });

  it("uses only the address for a street address", () => {
    expect(
      venueLocation({
        name: "1700 Hampton St",
        address: "1700 Hampton St, Richmond, VA 23220, USA",
        types: ["street_address"],
      }),
    ).toBe("1700 Hampton St, Richmond, VA 23220");
  });

  it("doesn't repeat a name the address starts with", () => {
    expect(
      venueLocation({
        name: "Richmond Raceway",
        address: "Richmond Raceway, 600 E Laburnum Ave, Richmond, VA 23222, USA",
        types: ["stadium"],
      }),
    ).toBe("Richmond Raceway, 600 E Laburnum Ave, Richmond, VA 23222");
  });

  it("uses only the address for towns and areas", () => {
    expect(
      venueLocation({ name: "Richmond", address: "Richmond, VA, USA", types: ["locality"] }),
    ).toBe("Richmond, VA");
  });

  it("keeps whatever Google gave when something is missing", () => {
    expect(venueLocation({ name: "Somewhere", address: null, types: [] })).toBe("Somewhere");
    expect(venueLocation({ name: null, address: "Norfolk, VA, USA", types: [] })).toBe(
      "Norfolk, VA",
    );
    expect(venueLocation({ name: null, address: null, types: [] })).toBeNull();
  });

  it("keeps a country other than the US", () => {
    expect(
      venueLocation({
        name: "Venue",
        address: "1 Main St, Toronto, ON, Canada",
        types: ["establishment"],
      }),
    ).toBe("Venue, 1 Main St, Toronto, ON, Canada");
  });
});
