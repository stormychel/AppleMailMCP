//
//  calendar-fixture.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/08/2026.
//

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APPLE_EPOCH_OFFSET } from "../src/calendar/format.ts";

export type CalendarFixture = {
  dir: string;
  dbPath: string;
};

/** ISO-8601 (UTC) to Core Data reference-date seconds. */
export function apple(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000) - APPLE_EPOCH_OFFSET;
}

export const CACHE_ZONE = "Europe/Brussels";

/**
 * Midnight on this date **in `zone`**, as Core Data reference-date seconds.
 *
 * This is how OccurrenceCache really stores an all-day event — 2026-09-03 is
 * held as 2026-09-02T22:00:00Z in a UTC+2 zone — while CalendarItem holds the
 * same day as UTC midnight. Writing both conventions into the fixture is the
 * point: with UTC midnight in both, a reader that ignores the zone looks
 * correct here and reports every cached all-day event a day early on a real
 * store.
 */
export function appleZonedMidnight(date: string, zone: string = CACHE_ZONE): number {
  const utcMidnight = Date.parse(`${date}T00:00:00Z`);
  const at = new Date(utcMidnight);
  const asUtc = new Date(at.toLocaleString("en-US", { timeZone: "UTC" }));
  const asZone = new Date(at.toLocaleString("en-US", { timeZone: zone }));
  const offsetMs = asZone.getTime() - asUtc.getTime();
  return Math.floor((utcMidnight - offsetMs) / 1000) - APPLE_EPOCH_OFFSET;
}

export const CACHE_START = apple("2026-01-01T00:00:00Z");
export const CACHE_END = apple("2027-01-01T00:00:00Z");

export const EVENT_IDS = {
  standup: 1,
  offsite: 2,
  weeklySync: 3,
  ancientDinner: 4,
  hidden: 5,
  reminder: 6,
  conference: 7,
  sprintReview: 8,
} as const;

/**
 * Mirrors the column names and the join keys verified against a real
 * Calendar.sqlitedb (macOS 26.6): Participant.owner_id -> CalendarItem.ROWID,
 * Participant.identity_id -> Identity.rowid, Recurrence.owner_id and
 * Alarm.calendaritem_owner_id -> CalendarItem.ROWID. Identity genuinely has no
 * declared ROWID column there, so it has none here either.
 */
export function createCalendarFixture(dir?: string): CalendarFixture {
  const root = dir ?? mkdtempSync(join(tmpdir(), "applecal-fixture-"));
  const dbPath = join(root, "Calendar.sqlitedb");
  const db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE _SqliteDatabaseProperties (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE Store (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT,
      type INTEGER,
      external_id TEXT
    );
    CREATE TABLE Calendar (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      store_id INTEGER,
      title TEXT,
      type TEXT,
      flags INTEGER,
      symbolic_color_name TEXT,
      notes TEXT,
      UUID TEXT
    );
    CREATE TABLE Location (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT,
      address TEXT
    );
    CREATE TABLE Identity (
      display_name TEXT,
      address TEXT,
      first_name TEXT,
      last_name TEXT
    );
    CREATE TABLE Participant (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type INTEGER,
      type INTEGER,
      status INTEGER,
      role INTEGER,
      identity_id INTEGER,
      owner_id INTEGER,
      email TEXT,
      is_self INTEGER
    );
    CREATE TABLE Recurrence (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      frequency INTEGER,
      interval INTEGER,
      count INTEGER,
      end_date REAL,
      specifier TEXT,
      owner_id INTEGER
    );
    CREATE TABLE ExceptionDate (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER,
      date REAL
    );
    CREATE TABLE Alarm (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger_date REAL,
      trigger_interval INTEGER,
      type INTEGER,
      calendaritem_owner_id INTEGER,
      disabled INTEGER
    );
    CREATE TABLE OccurrenceCache (
      day REAL,
      event_id INTEGER,
      calendar_id INTEGER,
      store_id INTEGER,
      occurrence_date REAL,
      occurrence_start_date REAL,
      occurrence_end_date REAL
    );
    CREATE TABLE CalendarItem (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      summary TEXT,
      location_id INTEGER,
      description TEXT,
      start_date REAL,
      start_tz TEXT,
      end_date REAL,
      end_tz TEXT,
      all_day INTEGER,
      calendar_id INTEGER,
      orig_item_id INTEGER,
      organizer_id INTEGER,
      status INTEGER,
      url TEXT,
      last_modified REAL,
      creation_date REAL,
      hidden INTEGER,
      has_recurrences INTEGER,
      has_attachment INTEGER,
      has_attendees INTEGER,
      UUID TEXT,
      entity_type INTEGER,
      phantom_master INTEGER,
      conference_url TEXT
    );
  `);

  const props = db.prepare(`INSERT INTO _SqliteDatabaseProperties (key, value) VALUES (?, ?)`);
  props.run("_ClientVersion", "19002");
  props.run("OccurrenceCacheStart", String(CACHE_START));
  props.run("OccurrenceCacheEnd", String(CACHE_END));
  props.run("OccurrenceCacheTimeZone", CACHE_ZONE);

  const store = db.prepare(`INSERT INTO Store (ROWID, name, type, external_id) VALUES (?, ?, ?, ?)`);
  store.run(1, "iCloud", 2, "ACCOUNT-UUID");
  store.run(2, "Other", 5, null);

  const calendar = db.prepare(
    `INSERT INTO Calendar (ROWID, store_id, title, type, symbolic_color_name, notes, UUID)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  calendar.run(1, 1, "Personal", null, "blue", "everyday", "CAL-1");
  calendar.run(2, 2, "Birthdays", null, "orange", null, "CAL-2");

  db.prepare(`INSERT INTO Location (ROWID, title, address) VALUES (?, ?, ?)`).run(
    1,
    "Office",
    "1 Main Street",
  );

  const item = db.prepare(`
    INSERT INTO CalendarItem (
      ROWID, summary, location_id, description, start_date, start_tz, end_date, end_tz,
      all_day, calendar_id, organizer_id, status, url, last_modified, creation_date,
      hidden, has_recurrences, has_attachment, has_attendees, UUID, entity_type,
      phantom_master, conference_url
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  item.run(
    EVENT_IDS.standup, "Standup", 1, "Daily sync notes",
    apple("2026-09-01T09:00:00Z"), "Europe/Brussels", apple("2026-09-01T09:30:00Z"), "Europe/Brussels",
    0, 1, 1, 1, "https://example.com/standup", apple("2026-08-20T10:00:00Z"), apple("2026-08-01T10:00:00Z"),
    0, 0, 0, 1, "UID-STANDUP", 2, null, "https://meet.example.com/abc",
  );

  // All-day: floating timezone, midnight-aligned, inclusive 23:59:59 end —
  // exactly how Calendar stores them.
  item.run(
    EVENT_IDS.offsite, "Team offsite", null, null,
    apple("2026-09-03T00:00:00Z"), "_float", apple("2026-09-03T00:00:00Z") + 86399, "_float",
    1, 1, null, 1, null, null, null,
    0, 0, 0, 0, "UID-OFFSITE", 2, null, null,
  );

  item.run(
    EVENT_IDS.weeklySync, "Weekly sync", null, null,
    apple("2026-09-02T13:00:00Z"), "Europe/Brussels", apple("2026-09-02T14:00:00Z"), "Europe/Brussels",
    0, 1, null, 1, null, null, null,
    0, 1, 0, 0, "UID-WEEKLY", 2, null, null,
  );

  // Outside the occurrence cache window, so only the direct query can find it.
  item.run(
    EVENT_IDS.ancientDinner, "Ancient dinner", null, null,
    apple("2019-05-05T18:00:00Z"), "Europe/Brussels", apple("2019-05-05T21:00:00Z"), "Europe/Brussels",
    0, 1, null, 1, null, null, null,
    0, 0, 0, 0, "UID-ANCIENT", 2, null, null,
  );

  item.run(
    EVENT_IDS.hidden, "Hidden thing", null, null,
    apple("2026-09-01T11:00:00Z"), "Europe/Brussels", apple("2026-09-01T12:00:00Z"), "Europe/Brussels",
    0, 1, null, 1, null, null, null,
    1, 0, 0, 0, "UID-HIDDEN", 2, null, null,
  );

  // entity_type 1 is a reminder. Reminders share this database and must never
  // surface from an event search.
  item.run(
    EVENT_IDS.reminder, "Buy milk", null, null,
    apple("2026-09-01T08:00:00Z"), "Europe/Brussels", apple("2026-09-01T08:00:00Z"), "Europe/Brussels",
    0, 1, null, 1, null, null, null,
    0, 0, 0, 0, "UID-REMINDER", 1, null, null,
  );

  // Spans three days, so the cache holds one row per day for it. Repeating, so
  // the direct query cannot find it and the cache is the only source — which is
  // what makes a per-query LIMIT spent on its three rows visible.
  item.run(
    EVENT_IDS.conference, "Conference", null, null,
    apple("2026-09-20T08:00:00Z"), "Europe/Brussels", apple("2026-09-22T17:00:00Z"), "Europe/Brussels",
    0, 1, null, 1, null, null, null,
    0, 1, 0, 0, "UID-CONFERENCE", 2, null, null,
  );

  item.run(
    EVENT_IDS.sprintReview, "Sprint review", null, null,
    apple("2026-09-23T09:00:00Z"), "Europe/Brussels", apple("2026-09-23T10:00:00Z"), "Europe/Brussels",
    0, 1, null, 1, null, null, null,
    0, 1, 0, 0, "UID-SPRINT", 2, null, null,
  );

  const identity = db.prepare(`INSERT INTO Identity (rowid, display_name, address) VALUES (?, ?, ?)`);
  identity.run(1, "Ada Lovelace", "ada@example.com");
  identity.run(2, "Grace Hopper", "grace@example.com");

  const participant = db.prepare(
    `INSERT INTO Participant (ROWID, entity_type, type, status, role, identity_id, owner_id, email, is_self)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  participant.run(1, 2, 1, 2, 1, 1, EVENT_IDS.standup, "ada@example.com", 1);
  participant.run(2, 2, 1, 1, 2, 2, EVENT_IDS.standup, "grace@example.com", 0);

  db.prepare(
    `INSERT INTO Recurrence (ROWID, frequency, interval, count, end_date, specifier, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(1, 2, 1, 0, null, "FREQ=WEEKLY", EVENT_IDS.weeklySync);
  db.prepare(
    `INSERT INTO Recurrence (ROWID, frequency, interval, count, end_date, specifier, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(2, 3, 1, 0, null, "FREQ=MONTHLY", EVENT_IDS.conference);
  db.prepare(
    `INSERT INTO Recurrence (ROWID, frequency, interval, count, end_date, specifier, owner_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(3, 2, 1, 0, null, "FREQ=WEEKLY", EVENT_IDS.sprintReview);

  const alarm = db.prepare(
    `INSERT INTO Alarm (ROWID, trigger_date, trigger_interval, type, calendaritem_owner_id, disabled)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  alarm.run(1, null, -900, 1, EVENT_IDS.standup, 0);
  alarm.run(2, null, -600, 1, EVENT_IDS.standup, 1);

  const occurrence = db.prepare(`
    INSERT INTO OccurrenceCache (day, event_id, calendar_id, store_id, occurrence_date, occurrence_start_date, occurrence_end_date)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  // Matches how Calendar really fills this table: occurrence_date carries the
  // start and occurrence_start_date is NULL — true for 3,727 of 4,108 rows on
  // the store checked. Populating occurrence_start_date on every row would
  // make a query that reads only that column look correct here while dropping
  // 90% of the real cache.
  //
  // The cache holds non-recurring events too, which is what makes deduplication
  // against the direct query necessary.
  occurrence.run(
    apple("2026-09-01T00:00:00Z"), EVENT_IDS.standup, 1, 1,
    apple("2026-09-01T09:00:00Z"), null, apple("2026-09-01T09:30:00Z"),
  );
  for (const day of ["2026-09-02", "2026-09-09", "2026-09-16"]) {
    occurrence.run(
      apple(`${day}T00:00:00Z`), EVENT_IDS.weeklySync, 1, 1,
      apple(`${day}T13:00:00Z`), null, apple(`${day}T14:00:00Z`),
    );
  }
  // A multi-day event: one row per day, each naming that day in
  // occurrence_date and the event's true start in occurrence_start_date.
  for (const day of ["2026-09-20", "2026-09-21", "2026-09-22"]) {
    occurrence.run(
      apple(`${day}T00:00:00Z`), EVENT_IDS.conference, 1, 1,
      apple(`${day}T00:00:00Z`), apple("2026-09-20T08:00:00Z"), apple("2026-09-22T17:00:00Z"),
    );
  }
  occurrence.run(
    apple("2026-09-23T00:00:00Z"), EVENT_IDS.sprintReview, 1, 1,
    apple("2026-09-23T09:00:00Z"), null, apple("2026-09-23T10:00:00Z"),
  );
  // An all-day event as the cache really holds one: local midnight in
  // OccurrenceCacheTimeZone, with an inclusive 23:59:59 end. The same day sits
  // at UTC midnight in CalendarItem, so this row and that one must render to
  // the same date.
  occurrence.run(
    appleZonedMidnight("2026-09-03"), EVENT_IDS.offsite, 1, 1,
    appleZonedMidnight("2026-09-03"), null, appleZonedMidnight("2026-09-03") + 86_399,
  );

  db.close();
  return { dir: root, dbPath };
}
