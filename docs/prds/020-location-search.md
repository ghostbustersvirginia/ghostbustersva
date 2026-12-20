# PRD 020: Place Search for Event Locations

**Status:** implemented
**Author:** Jonathan Cook
**Date:** 2026-12-20

## Goal

When an event editor types a location while adding (PRD 019) or editing (PRD 018) an
event, Google suggests matching places. Choosing one saves the venue's name and full
address, such as "Maymont, 1700 Hampton St, Richmond, VA 23220", so members get a
location that maps, geocodes and navigates correctly.

## Background

- The location field was free text. Editors often typed only a venue name ("Maymont")
  or a partial address, which the map (PRD 009) may place in the wrong spot or not at all.
- The member calendar already loads the Maps JavaScript API with
  `PUBLIC_GOOGLE_MAPS_BROWSER_KEY` (`google-maps.ts`). The Places library comes from the
  same loader with `importLibrary("places")`.
- The appearance request form uses the legacy `Autocomplete` widget, which Google
  deprecated for new customers. This uses the Places API (New) data classes
  (`AutocompleteSuggestion`, `Place`) and the site's own list, styled like the form.

## Scope

- In: the location field in the event dialog's edit mode, for new and existing events.
- Out: changing the appearance request form; storing place IDs or coordinates with the
  event (the server still geocodes the location text, PRD 009).

## Requirements

### R1. Suggestions

1. Suggestions are looked up only for text the editor types, not for a location the
   event already had, so opening an event to edit doesn't call Google.
2. The lookup waits 250 ms after typing stops and needs at least 3 characters. A late
   answer for older text is ignored.
3. Results are US places, biased to Virginia (not limited to it).
4. The field is an ARIA combobox: Down and Up move through the list, Enter chooses,
   Escape closes the list without closing the dialog or asking to discard, and leaving
   the field closes it. A live region says how many places were found. Clicking a
   place keeps focus in the field.
5. The field still takes any text, such as "Discord" or "TBA". Without a browser key, or
   if Google can't be reached, it's a plain text field.
6. The list shows "Powered by Google", as Google requires when results aren't on a map.
7. Typing and the chosen place's details share one Places session token, so Google bills
   the pair as one session.

### R2. The saved text

1. A venue saves as its name, then its address: "Maymont, 1700 Hampton St, Richmond, VA
   23220".
2. A place that is only an address or an area (street address, premise, town, ZIP code
   and similar types) saves as the address alone.
3. The name isn't repeated when the address already starts with it, and ", USA" is
   dropped from US addresses.
4. If Google's place details fail, the suggestion's own text is used. The text is cut to
   the location limit (`MAX_LOCATION_LENGTH`).

## Setup

- In Google Cloud, enable **Places API (New)** for the project that owns the browser key.
- If the browser key has API restrictions, add **Places API (New)** to them, next to the
  Maps Embed and Maps JavaScript APIs (PRD 009). Its website restrictions don't change.
- Places Autocomplete and Place Details (Essentials fields: display name, formatted
  address, types) are billed per session; event editing is a few sessions a week.

## Acceptance Criteria

- [x] Typing a venue name in the location field lists Google places.
- [x] Choosing a venue saves its name and address; choosing a street address saves the
      address alone.
- [x] Free text still saves as typed.
- [x] The list works with the keyboard, and Escape closes only the list.
- [x] Opening an event to edit doesn't look up its existing location.

## Implementation

- `src/lib/member-calendar/venue.ts`: `venueLocation`, the saved text (R2), with tests in
  `tests/member-calendar-venue.test.ts`.
- `src/components/MemberCalendar/EventEditor/EditableLocation.tsx`: the combobox (R1).

### Hand checks (2026-12-20)

On a dev server, in the new-event form:

- "maymont" listed five places within half a second. Down and Enter saved
  "Maymont, 1700 Hampton St, Richmond, VA 23220", and focus stayed in the field.
- "600 E Laburnum Ave Richmond" listed the address and Richmond Raceway. Escape closed
  the list with the dialog still open and no discard prompt. Choosing the address saved
  "600 E Laburnum Ave, Richmond, VA 23222".
- "Discord" stayed "Discord" after Tab.
