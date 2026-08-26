//
//  format.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/08/2026.
//

import { epochToIso, parseDateInput } from "../format.ts";

/**
 * Calendar.sqlitedb stores dates as Core Data reference-date seconds — seconds
 * since 2001-01-01T00:00:00Z — as REAL, not as unix epochs. Mail's columns are
 * unix seconds, so nothing in ../format.ts can be pointed at these columns
 * without this offset.
 */
export const APPLE_EPOCH_OFFSET = 978_307_200;

/** Timezone Calendar writes for an all-day (date-only, unanchored) event. */
export const FLOATING_TZ = "_float";

export function appleToUnix(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return value + APPLE_EPOCH_OFFSET;
}

export function unixToApple(value: number): number {
  return value - APPLE_EPOCH_OFFSET;
}

/**
 * All-day events are stored floating and midnight-aligned: on this machine all
 * 742 of them carry `start_tz = '_float'` and a value exactly divisible by
 * 86400. Rendering one as an instant is how an all-day event ends up on the
 * wrong day for anyone east or west of UTC, so it comes back as a plain
 * calendar date and the caller can see from `allDay` which it is.
 */
export function appleToDisplay(
  value: number | null | undefined,
  allDay: boolean,
): string | null {
  const unix = appleToUnix(value);
  if (unix === null) {
    return null;
  }
  const iso = epochToIso(unix);
  if (!iso) {
    return null;
  }
  return allDay ? iso.slice(0, 10) : iso;
}

/**
 * Parses a query bound into Apple reference-date seconds. Accepts everything
 * the mail CLI accepts (ISO-8601, YYYYMMDD, unix epoch) so the two halves of
 * the project take dates the same way.
 */
export function parseAppleDateInput(value: string): number {
  return unixToApple(parseDateInput(value));
}

/**
 * Wall-clock components in the machine's local timezone. AppleScript builds a
 * date by assigning components, which is locale-proof in a way that handing it
 * a formatted string is not.
 */
export type LocalParts = {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
};

/**
 * A datetime with no offset means local wall-clock time — that is what a
 * person means by "3pm on Tuesday", and what Calendar will store. A value
 * carrying `Z` or an explicit offset is converted into local components, so
 * both spellings land on the same instant.
 */
/** Bare wall-clock: 2026-09-01, 2026-09-01T14:00, optionally with seconds. */
const LOCAL_SPEC = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2})?)?$/;

/** The same, carrying Z or an explicit offset, so it names an instant. */
const ABSOLUTE_SPEC =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * A datetime with no offset means local wall-clock time — that is what a
 * person means by "3pm on Tuesday", and what Calendar will store. A value
 * carrying `Z` or an explicit offset is converted into local components, so
 * both spellings land on the same instant.
 *
 * Only these two shapes are accepted. Anything else `Date` would take, it takes
 * by guessing: `2026-2-29` and `2026/02/29` both parse through the legacy
 * parser and roll forward to 1 March, and `+010000-01-01T00:00Z` yields a
 * five-digit year that no fixed-width format can carry. Rejecting the input is
 * the only answer that cannot create the wrong event.
 */
export function parseLocalDateTime(value: string): LocalParts {
  const trimmed = value.trim();
  const local = LOCAL_SPEC.exec(trimmed);

  if (!local && !ABSOLUTE_SPEC.test(trimmed)) {
    throw new Error(
      `Invalid date-time: ${value} (use 2026-09-01T14:00 for local time, or 2026-09-01T12:00Z)`,
    );
  }

  let parts: LocalParts;
  if (local) {
    const typed = {
      year: Number(local[1]),
      month: Number(local[2]),
      day: Number(local[3]),
      hours: Number(local[4] ?? "0"),
      minutes: Number(local[5] ?? "0"),
    };
    const built = new Date(typed.year, typed.month - 1, typed.day, typed.hours, typed.minutes);
    // Two-digit years: `new Date(26, ...)` means 1926. Not reachable through
    // LOCAL_SPEC, which demands four digits, but setFullYear costs nothing.
    built.setFullYear(typed.year);
    if (Number.isNaN(built.getTime())) {
      throw new Error(`Invalid date: ${value}`);
    }
    parts = partsOf(built);
    // `Date` rolls both impossible dates and nonexistent local times forward:
    // 2026-02-29T12:00 becomes 1 March, and 2026-03-29T02:30 in Brussels
    // becomes 03:30. Creating a different event from the one asked for is
    // exactly the confident-wrong-answer failure this project refuses to make.
    if (typed.year !== parts.year || typed.month !== parts.month || typed.day !== parts.day) {
      throw new Error(`Invalid date: ${value} (no such day)`);
    }
    if (typed.hours !== parts.hours || typed.minutes !== parts.minutes) {
      throw new Error(
        `${value} does not exist in this Mac's timezone — the clocks skip over it. Pick a time outside the daylight-saving gap.`,
      );
    }
  } else {
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid date-time: ${value}`);
    }
    parts = partsOf(parsed);
  }

  if (parts.year < 1 || parts.year > 9999) {
    throw new Error(`Year out of range: ${value} (1 to 9999)`);
  }
  // An hour the clocks repeat cannot be expressed as wall-clock components:
  // AppleScript would pick one of the two instants and there is no way to say
  // which was meant. It also makes ordering two endpoints ambiguous.
  if (isAmbiguousLocal(parts)) {
    throw new Error(
      `${value} is ambiguous on this Mac — the clocks repeat that hour, so it happens twice. Pick a time outside the daylight-saving overlap.`,
    );
  }
  return parts;
}

function partsOf(date: Date): LocalParts {
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hours: date.getHours(),
    minutes: date.getMinutes(),
  };
}

/** The instant these wall-clock components name on this Mac. */
export function localPartsToDate(parts: LocalParts): Date {
  const date = new Date(parts.year, parts.month - 1, parts.day, parts.hours, parts.minutes);
  date.setFullYear(parts.year);
  return date;
}

/**
 * A wall-clock time inside a fall-back overlap occurs twice, an hour apart. It
 * is detected by stepping an hour either way in absolute time: if the clock
 * still reads the same, that reading is not unique. Checked in both directions
 * because which of the two instants `Date` picks for ambiguous components is
 * not something to depend on.
 */
function isAmbiguousLocal(parts: LocalParts): boolean {
  const base = localPartsToDate(parts);
  const clock = (date: Date) => `${date.getHours()}:${date.getMinutes()}`;
  const here = clock(base);
  for (const shift of [3_600_000, -3_600_000]) {
    const moved = new Date(base.getTime() + shift);
    if (clock(moved) === here && moved.getDate() === base.getDate()) {
      return true;
    }
  }
  return false;
}

export function formatLocalParts(parts: LocalParts): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hours)}:${pad(parts.minutes)}`;
}

export const LOCAL_ONLY_NOTE =
  "Results are from the local Calendar store on this Mac only. A zero-result search means not found locally.";

export const NOT_FOUND_LOCALLY = "not found locally";
