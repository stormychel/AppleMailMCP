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
export function parseLocalDateTime(value: string): LocalParts {
  const trimmed = value.trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const parsed = dateOnly ? new Date(`${trimmed}T00:00:00`) : new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Invalid date-time: ${value} (use 2026-09-01T14:00 for local time, or 2026-09-01T12:00Z)`,
    );
  }
  return {
    year: parsed.getFullYear(),
    month: parsed.getMonth() + 1,
    day: parsed.getDate(),
    hours: parsed.getHours(),
    minutes: parsed.getMinutes(),
  };
}

export function formatLocalParts(parts: LocalParts): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hours)}:${pad(parts.minutes)}`;
}

export const LOCAL_ONLY_NOTE =
  "Results are from the local Calendar store on this Mac only. A zero-result search means not found locally.";

export const NOT_FOUND_LOCALLY = "not found locally";
