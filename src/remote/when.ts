//
//  when.ts
//  AppleMailMCP
//
//  Date and time-zone checks for calendar writes. Timed values become an
//  absolute ISO instant before they reach EventKit. All-day values stay
//  calendar dates; the end date is exclusive.
//

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;

export type WhenResult =
  | { ok: true; allDay: boolean; start: string; end: string; timeZone?: string }
  | { ok: false; message: string };

function ymdOk(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

function clockOk(hour: number, minute: number, second: number): boolean {
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

export function isTimeZone(name: string): boolean {
  if (!name || name.length > 80) return false;
  try {
    Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function formatParts(ms: number, timeZone: string): { y: number; m: number; d: number; h: number; min: number; s: number } | null {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const map: Record<string, string> = {};
  for (const part of dtf.formatToParts(new Date(ms))) map[part.type] = part.value;
  const hour = Number(map.hour);
  const day = Number(map.day);
  if (!Number.isFinite(hour) || !Number.isFinite(day)) return null;
  // A few ICU builds report midnight as 24:00 on the same civil day.
  if (hour === 24) {
    const shifted = new Date(ms);
    return formatParts(shifted.getTime() - 1, timeZone);
  }
  return {
    y: Number(map.year),
    m: Number(map.month),
    d: day,
    h: hour,
    min: Number(map.minute),
    s: Number(map.second),
  };
}

/** Interpret a wall time in an IANA zone as an absolute Date. */
export function zonedLocalToDate(local: string, timeZone: string): Date | null {
  const match = DATE_TIME.exec(local);
  if (!match || match[7]) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  if (!ymdOk(year, month, day) || !clockOk(hour, minute, second)) return null;
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  const asZone = (ms: number) => {
    const parts = formatParts(ms, timeZone);
    if (!parts) return null;
    return Date.UTC(parts.y, parts.m - 1, parts.d, parts.h, parts.min, parts.s);
  };
  const first = asZone(utcGuess);
  if (first === null) return null;
  const rough = utcGuess - (first - utcGuess);
  const zonedAtRough = asZone(rough);
  if (zonedAtRough === null) return null;
  const instant = utcGuess - (zonedAtRough - rough);
  const check = formatParts(instant, timeZone);
  if (!check) return null;
  if (
    check.y !== year ||
    check.m !== month ||
    check.d !== day ||
    check.h !== hour ||
    check.min !== minute ||
    check.s !== second
  ) {
    return null;
  }
  return new Date(instant);
}

function nextDate(isoDate: string): string {
  const match = DATE_ONLY.exec(isoDate);
  if (!match) return isoDate;
  const probe = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  probe.setUTCDate(probe.getUTCDate() + 1);
  return probe.toISOString().slice(0, 10);
}

function compareDates(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type ParsedStamp =
  | { kind: "date"; value: string }
  | { kind: "instant"; iso: string }
  | { kind: "zoned"; local: string };

function parseStamp(value: string): ParsedStamp | null {
  const date = DATE_ONLY.exec(value);
  if (date) {
    if (!ymdOk(Number(date[1]), Number(date[2]), Number(date[3]))) return null;
    return { kind: "date", value };
  }
  const time = DATE_TIME.exec(value);
  if (!time) return null;
  const year = Number(time[1]);
  const month = Number(time[2]);
  const day = Number(time[3]);
  const hour = Number(time[4]);
  const minute = Number(time[5]);
  const second = Number(time[6] ?? 0);
  if (!ymdOk(year, month, day) || !clockOk(hour, minute, second)) return null;
  if (time[7]) {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) return null;
    return { kind: "instant", iso: new Date(ms).toISOString() };
  }
  const local = `${time[1]}-${time[2]}-${time[3]}T${time[4]}:${time[5]}:${String(second).padStart(2, "0")}`;
  return { kind: "zoned", local };
}

export function resolveWhen(
  input: { start: string; end?: string; allDay: boolean; timeZone?: string },
  defaultZone: string,
): WhenResult {
  const zone = input.timeZone ?? defaultZone;
  if (input.timeZone !== undefined && !isTimeZone(input.timeZone)) {
    return { ok: false, message: `timeZone must be an IANA name such as Europe/Brussels (got ${input.timeZone}).` };
  }
  if (!isTimeZone(zone)) {
    return { ok: false, message: "This Mac has no local time zone to use. Pass timeZone." };
  }
  const start = parseStamp(input.start.trim());
  if (!start) return { ok: false, message: `start is not a date or time (${input.start}).` };

  if (input.allDay) {
    if (start.kind !== "date") {
      return { ok: false, message: "All-day events take start as YYYY-MM-DD, without a time." };
    }
    let end = start.value;
    if (input.end !== undefined && input.end.trim() !== "") {
      const parsedEnd = parseStamp(input.end.trim());
      if (!parsedEnd || parsedEnd.kind !== "date") {
        return { ok: false, message: "All-day events take end as YYYY-MM-DD. The end date is exclusive." };
      }
      end = parsedEnd.value;
      if (compareDates(end, start.value) <= 0) {
        return { ok: false, message: "The end date must be after the start date." };
      }
    } else {
      end = nextDate(start.value);
    }
    return { ok: true, allDay: true, start: start.value, end, timeZone: input.timeZone };
  }

  if (start.kind === "date") {
    return { ok: false, message: "Timed events need a start time, or set allDay to true." };
  }
  if (input.end === undefined || input.end.trim() === "") {
    return { ok: false, message: "Timed events need an end." };
  }
  const parsedEnd = parseStamp(input.end.trim());
  if (!parsedEnd || parsedEnd.kind === "date") {
    return { ok: false, message: "Timed events need an end time." };
  }

  const startDate = start.kind === "instant" ? new Date(start.iso) : zonedLocalToDate(start.local, zone);
  const endDate = parsedEnd.kind === "instant" ? new Date(parsedEnd.iso) : zonedLocalToDate(parsedEnd.local, zone);
  if (!startDate || !endDate) {
    return {
      ok: false,
      message: "That wall time does not exist in this time zone (a daylight-saving gap) or the time zone is wrong.",
    };
  }
  if (endDate.getTime() <= startDate.getTime()) {
    return { ok: false, message: "The end must be after the start." };
  }
  return {
    ok: true,
    allDay: false,
    start: startDate.toISOString(),
    end: endDate.toISOString(),
    timeZone: input.timeZone,
  };
}

export function resolveInstant(value: string, timeZone: string | undefined, defaultZone: string): string | null {
  const parsed = parseStamp(value.trim());
  if (!parsed) return null;
  if (parsed.kind === "date") {
    const zone = timeZone ?? defaultZone;
    if (!isTimeZone(zone)) return null;
    const date = zonedLocalToDate(`${parsed.value}T00:00:00`, zone);
    return date ? date.toISOString() : null;
  }
  if (parsed.kind === "instant") return parsed.iso;
  const zone = timeZone ?? defaultZone;
  if (!isTimeZone(zone)) return null;
  const date = zonedLocalToDate(parsed.local, zone);
  return date ? date.toISOString() : null;
}
