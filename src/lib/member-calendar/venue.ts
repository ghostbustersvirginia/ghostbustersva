/**
 * The location text saved for a place chosen from Google's suggestions
 * (PRD 020, R2). Browser-safe and pure.
 */

/** Place types that are just an address or an area, not a venue with a name worth adding. */
const ADDRESS_TYPES = new Set([
  "street_address",
  "premise",
  "subpremise",
  "route",
  "intersection",
  "plus_code",
  "postal_code",
  "locality",
  "sublocality",
  "neighborhood",
  "administrative_area_level_1",
  "administrative_area_level_2",
  "country",
  "geocode",
]);

export interface ChosenPlace {
  /** Google's display name, such as "Maymont". */
  name: string | null;
  /** Such as "1700 Hampton St, Richmond, VA 23220, USA". */
  address: string | null;
  types: readonly string[];
}

/** Drops the country from US addresses; members are all in the US. */
function trimCountry(address: string): string {
  return address.replace(/,\s*(USA|United States)$/i, "").trim();
}

/**
 * "Maymont, 1700 Hampton St, Richmond, VA 23220" for a venue (R2.1), or just
 * the address for a place that is only an address (R2.2). Null when Google
 * gave neither.
 */
export function venueLocation(place: ChosenPlace): string | null {
  const name = place.name?.trim() ?? "";
  const address = place.address ? trimCountry(place.address) : "";
  if (!address) return name || null;
  const isAddress = place.types.length > 0 && place.types.every((type) => ADDRESS_TYPES.has(type));
  // The name is part of the address already, or the place is only an address.
  if (!name || isAddress || address.toLowerCase().startsWith(name.toLowerCase())) {
    return address;
  }
  return `${name}, ${address}`;
}
