//
//  calendar.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/08/2026.
//

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { getEvent, listCalendars, searchEvents } from "../src/calendar/events.ts";
import {
  appleToDisplay,
  parseAppleDateInput,
  parseRangeBound,
  unixToApple,
} from "../src/calendar/format.ts";
import { openCalendarSession } from "../src/calendar/session.ts";
import { calendarRootForHome, isInsideLiveCalendarStore } from "../src/calendar/store.ts";
import { apple, createCalendarFixture, EVENT_IDS } from "./calendar-fixture.ts";

const fixture = createCalendarFixture();

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

function withIndex<T>(fn: (index: ReturnType<typeof openCalendarSession>["index"]) => T): T {
  const session = openCalendarSession({ dbPath: fixture.dbPath });
  try {
    return fn(session.index);
  } finally {
    session.close();
  }
}

const SEPTEMBER = {
  from: parseAppleDateInput("2026-09-01"),
  to: parseAppleDateInput("2026-09-30"),
};

describe("calendar dates", () => {
  it("converts the Core Data reference date, not the unix epoch", () => {
    // 2026-08-26T00:00:00Z is 1787961600 unix; the same instant is
    // 809654400 in Core Data reference-date seconds.
    assert.equal(unixToApple(1_787_961_600), 809_654_400);
    assert.equal(appleToDisplay(apple("2026-08-26T10:30:00Z"), false), "2026-08-26T10:30:00.000Z");
  });

  it("renders all-day events as a plain date so they cannot shift a day", () => {
    assert.equal(appleToDisplay(apple("2026-09-03T00:00:00Z"), true), "2026-09-03");
  });
});

describe("range bounds", () => {
  it("stretches a bare date across the whole local day", () => {
    const from = parseRangeBound("2026-09-03", "from");
    const to = parseRangeBound("2026-09-03", "to");
    // Midnight to 23:59:59 of one day, whatever this machine's offset is.
    assert.equal(to - from, 86_399);
    assert.equal(parseRangeBound("20260903", "from"), from);
  });

  it("uses a timestamp as the instant it names", () => {
    assert.equal(
      parseRangeBound("2026-09-03T12:00:00Z", "to"),
      parseAppleDateInput("2026-09-03T12:00:00Z"),
    );
  });

  it("refuses a bare date that does not exist", () => {
    assert.throws(() => parseRangeBound("2026-02-29", "from"), /no such day/);
  });

  it("does not pull the next day's all-day events into a single-day search", () => {
    // The occurrence cache anchors an all-day event to local midnight, so an
    // upper bound at the next day's midnight matches its start exactly. Asking
    // for one day must not answer with the following day's events.
    const third = withIndex((index) =>
      searchEvents(index, {
        from: parseRangeBound("2026-09-03", "from"),
        to: parseRangeBound("2026-09-03", "to"),
      }),
    );
    assert.deepEqual(
      third.events.map((e) => e.id),
      [EVENT_IDS.offsite],
    );

    const second = withIndex((index) =>
      searchEvents(index, {
        from: parseRangeBound("2026-09-02", "from"),
        to: parseRangeBound("2026-09-02", "to"),
      }),
    );
    assert.equal(second.events.some((e) => e.id === EVENT_IDS.offsite), false);
  });
});

describe("listCalendars", () => {
  it("joins each calendar to the account that owns it", () => {
    const result = withIndex((index) => listCalendars(index));
    assert.equal(result.count, 2);
    assert.equal(result.source, "local");
    const personal = result.calendars.find((c) => c.title === "Personal");
    assert.equal(personal?.account, "iCloud");
    assert.equal(personal?.accountType, "2");
    assert.equal(personal?.color, "blue");
  });
});

describe("searchEvents", () => {
  it("returns timed events as instants and all-day events as dates", () => {
    const result = withIndex((index) => searchEvents(index, SEPTEMBER));
    const standup = result.events.find((e) => e.id === EVENT_IDS.standup);
    assert.equal(standup?.start, "2026-09-01T09:00:00.000Z");
    assert.equal(standup?.timeZone, "Europe/Brussels");
    assert.equal(standup?.location, "Office");
    assert.equal(standup?.calendar, "Personal");
    assert.equal(standup?.["has-attendees"], true);

    const offsite = result.events.filter((e) => e.id === EVENT_IDS.offsite);
    // The cache holds this day as local midnight and CalendarItem holds it as
    // UTC midnight. Both must render to the 3rd — and therefore deduplicate to
    // one row rather than appearing as the 2nd and the 3rd.
    assert.equal(offsite.length, 1);
    assert.equal(offsite[0].allDay, true);
    assert.equal(offsite[0].start, "2026-09-03");
    // Inclusive end: a one-day all-day event must not report the next day.
    assert.equal(offsite[0].end, "2026-09-03");
  });

  it("expands a repeating event once per occurrence", () => {
    const result = withIndex((index) => searchEvents(index, SEPTEMBER));
    const weekly = result.events.filter((e) => e.id === EVENT_IDS.weeklySync);
    assert.deepEqual(
      weekly.map((e) => e.start),
      [
        "2026-09-02T13:00:00.000Z",
        "2026-09-09T13:00:00.000Z",
        "2026-09-16T13:00:00.000Z",
      ],
    );
    assert.equal(weekly.every((e) => e.recurring && e.occurrence), true);
  });

  it("reads the occurrence start from occurrence_date when the cache leaves it null", () => {
    // Calendar fills occurrence_start_date only when it differs from
    // occurrence_date. Reading only that column drops 90% of the real cache,
    // silently, because comparing against NULL is not an error.
    const result = withIndex((index) => searchEvents(index, SEPTEMBER));
    const weekly = result.events.filter((e) => e.id === EVENT_IDS.weeklySync);
    assert.equal(weekly.length, 3);
    assert.equal(weekly.every((e) => e.start !== null), true);
  });

  it("collapses a multi-day event's per-day cache rows into one occurrence", () => {
    const result = withIndex((index) => searchEvents(index, SEPTEMBER));
    const conference = result.events.filter((e) => e.id === EVENT_IDS.conference);
    assert.equal(conference.length, 1);
    assert.equal(conference[0].start, "2026-09-20T08:00:00.000Z");
    assert.equal(conference[0].end, "2026-09-22T17:00:00.000Z");
  });

  it("does not return an event twice when it is in both the cache and the item table", () => {
    const result = withIndex((index) => searchEvents(index, SEPTEMBER));
    assert.equal(result.events.filter((e) => e.id === EVENT_IDS.standup).length, 1);
  });

  it("excludes hidden items and reminders", () => {
    const result = withIndex((index) => searchEvents(index, SEPTEMBER));
    const ids = result.events.map((e) => e.id);
    assert.equal(ids.includes(EVENT_IDS.hidden), false);
    assert.equal(ids.includes(EVENT_IDS.reminder), false);
  });

  it("finds non-repeating events from before the occurrence cache window", () => {
    const result = withIndex((index) =>
      searchEvents(index, {
        from: parseAppleDateInput("2019-01-01"),
        to: parseAppleDateInput("2019-12-31"),
      }),
    );
    assert.deepEqual(
      result.events.map((e) => e.id),
      [EVENT_IDS.ancientDinner],
    );
  });

  it("says so when the range reaches outside the window instead of answering confidently", () => {
    const result = withIndex((index) =>
      searchEvents(index, {
        from: parseAppleDateInput("2019-01-01"),
        to: parseAppleDateInput("2030-01-01"),
      }),
    );
    assert.equal(result.notes?.length, 2);
    assert.match(result.notes?.[0] ?? "", /only expanded from 2026-01-01/);
    assert.match(result.notes?.[1] ?? "", /only expanded to 2027-01-01/);
    assert.equal(result.occurrenceWindow.timeZone, "Europe/Brussels");
  });

  it("warns about an unbounded side of the range, not just an out-of-range one", () => {
    const openEnded = withIndex((index) =>
      searchEvents(index, { from: parseAppleDateInput("2026-09-01") }),
    );
    assert.equal(openEnded.notes?.length, 1);
    assert.match(openEnded.notes?.[0] ?? "", /only expanded to 2027-01-01/);

    const openStart = withIndex((index) =>
      searchEvents(index, { to: parseAppleDateInput("2026-09-30") }),
    );
    assert.match(openStart.notes?.[0] ?? "", /only expanded from 2026-01-01/);

    const bothOpen = withIndex((index) => searchEvents(index, {}));
    assert.equal(bothOpen.notes?.length, 2);
  });

  it("reports a zero-result search as not found locally", () => {
    const result = withIndex((index) => searchEvents(index, { title: "nothing matches this" }));
    assert.equal(result.count, 0);
    assert.match(result.note, /not found locally/);
  });

  it("filters by title, notes and calendar", () => {
    assert.deepEqual(
      withIndex((index) => searchEvents(index, { ...SEPTEMBER, title: "stand" })).events.map((e) => e.id),
      [EVENT_IDS.standup],
    );
    assert.deepEqual(
      withIndex((index) => searchEvents(index, { ...SEPTEMBER, notes: "sync notes" })).events.map((e) => e.id),
      [EVENT_IDS.standup],
    );
    assert.equal(
      withIndex((index) => searchEvents(index, { ...SEPTEMBER, calendar: "Birthdays" })).count,
      0,
    );
  });

  it("does not spend the limit on one multi-day event's per-day rows", () => {
    // Both events here are repeating, so the cache is their only source: with a
    // per-query LIMIT of 2, the conference's three rows would consume it and
    // the sprint review would vanish from a list that reported room for two.
    const result = withIndex((index) =>
      searchEvents(index, {
        from: parseAppleDateInput("2026-09-20"),
        to: parseAppleDateInput("2026-09-30"),
        limit: 2,
      }),
    );
    assert.deepEqual(
      result.events.map((e) => e.id),
      [EVENT_IDS.conference, EVENT_IDS.sprintReview],
    );
  });

  it("caps the number of rows returned", () => {
    const result = withIndex((index) => searchEvents(index, { ...SEPTEMBER, limit: 2 }));
    assert.equal(result.events.length, 2);
    assert.equal(result.limit, 2);
  });
});

describe("getEvent", () => {
  it("returns notes, organizer, attendees, recurrence and enabled alarms", () => {
    const standup = withIndex((index) => getEvent(index, EVENT_IDS.standup));
    assert.equal(standup.title, "Standup");
    assert.equal(standup.notes, "Daily sync notes");
    assert.equal(standup.organizer, "Ada Lovelace <ada@example.com>");
    assert.deepEqual(
      standup.attendees.map((a) => a.email),
      ["ada@example.com", "grace@example.com"],
    );
    assert.equal(standup.attendees[0].isSelf, true);
    assert.equal(standup.recurrence, null);
    // The disabled alarm is not an alarm the user will be shown.
    assert.deepEqual(standup.alarms.map((a) => a.triggerInterval), [-900]);
    assert.equal(standup.conferenceUrl, "https://meet.example.com/abc");

    const weekly = withIndex((index) => getEvent(index, EVENT_IDS.weeklySync));
    assert.equal(weekly.recurrence?.frequency, 2);
    assert.equal(weekly.recurrence?.specifier, "FREQ=WEEKLY");
  });

  it("marks a hidden item as hidden rather than pretending it is gone", () => {
    const hidden = withIndex((index) => getEvent(index, EVENT_IDS.hidden));
    assert.equal(hidden.hidden, true);
    const standup = withIndex((index) => getEvent(index, EVENT_IDS.standup));
    assert.equal(standup.hidden, false);
  });

  it("refuses to return a reminder as an event", () => {
    assert.throws(
      () => withIndex((index) => getEvent(index, EVENT_IDS.reminder)),
      /not found locally/,
    );
  });
});

describe("calendar store guards", () => {
  it("recognises the live group container", () => {
    const home = "/Users/nobody";
    assert.equal(
      isInsideLiveCalendarStore(join(calendarRootForHome(home), "Calendar.sqlitedb"), home),
      true,
    );
    assert.equal(isInsideLiveCalendarStore("/tmp/Calendar.sqlitedb", home), false);
  });

  it("errors clearly when the database is missing", () => {
    assert.throws(
      () => openCalendarSession({ dbPath: "/tmp/definitely-not-here/Calendar.sqlitedb" }),
      /not found/,
    );
  });

  it("errors clearly when a column it reads has gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "applecal-broken-"));
    const dbPath = join(dir, "Calendar.sqlitedb");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE CalendarItem (ROWID INTEGER PRIMARY KEY, summary TEXT);
      CREATE TABLE Calendar (ROWID INTEGER PRIMARY KEY);
      CREATE TABLE Store (ROWID INTEGER PRIMARY KEY);
      CREATE TABLE OccurrenceCache (event_id INTEGER);
      CREATE TABLE Participant (ROWID INTEGER PRIMARY KEY);
      CREATE TABLE Recurrence (ROWID INTEGER PRIMARY KEY);
      CREATE TABLE Location (ROWID INTEGER PRIMARY KEY);
      CREATE TABLE Alarm (ROWID INTEGER PRIMARY KEY);
    `);
    db.close();
    try {
      assert.throws(
        () => openCalendarSession({ dbPath }),
        /CalendarItem is missing .*start_date.*Refusing to guess/s,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("errors clearly when a table it reads has gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "applecal-bare-"));
    const dbPath = join(dir, "Calendar.sqlitedb");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE CalendarItem (ROWID INTEGER PRIMARY KEY);`);
    db.close();
    try {
      assert.throws(() => openCalendarSession({ dbPath }), /missing tables Calendar, Store/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows no statement but SELECT", () => {
    assert.throws(
      () => withIndex((index) => index.all(`DELETE FROM CalendarItem`)),
      /only SELECT/,
    );
  });
});
