//
//  remote-store-ids.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { readAliases } from "../src/remote/store-ids.ts";

const READ_LIST = "3C8C2A71-84BF-4C87-8EFD-BB4827650D15";

function seed(): string {
  const home = mkdtempSync(join(tmpdir(), "remote-ids-"));
  const stores = join(home, "Library/Group Containers/group.com.apple.reminders/Container_v1/Stores");
  const calendar = join(home, "Library/Group Containers/group.com.apple.calendar");
  mkdirSync(stores, { recursive: true });
  mkdirSync(calendar, { recursive: true });

  const icloud = new DatabaseSync(join(stores, "Data-ABC.sqlite"));
  icloud.exec(`
    CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER, Z_NAME TEXT);
    INSERT INTO Z_PRIMARYKEY VALUES (25, 'REMCDList'), (32, 'REMCDReminder');
    CREATE TABLE ZREMCDOBJECT (
      Z_PK INTEGER,
      Z_ENT INTEGER,
      ZNAME2 TEXT,
      ZTITLE TEXT,
      ZCKIDENTIFIER TEXT,
      ZEXTERNALIDENTIFIER TEXT,
      ZMARKEDFORDELETION INTEGER
    );
    INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZNAME2, ZCKIDENTIFIER, ZMARKEDFORDELETION)
      VALUES (1, 25, 'Home', '${READ_LIST}', 0);
    INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZTITLE, ZCKIDENTIFIER, ZEXTERNALIDENTIFIER, ZMARKEDFORDELETION)
      VALUES (2, 32, 'Milk', 'REM-CK', 'REM-EXT', 0);
    INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZNAME2, ZCKIDENTIFIER, ZMARKEDFORDELETION)
      VALUES (3, 25, 'Gone', 'GONE-ID', 1);
  `);
  icloud.close();

  const local = new DatabaseSync(join(stores, "Data-local.sqlite"));
  local.exec(`
    CREATE TABLE ZREMCDBASELIST (
      Z_PK INTEGER,
      ZNAME TEXT,
      ZCKIDENTIFIER TEXT,
      ZMARKEDFORDELETION INTEGER
    );
    INSERT INTO ZREMCDBASELIST VALUES (1, 'Reminders', 'LOCAL-LIST', 0);
  `);
  local.close();

  const cal = new DatabaseSync(join(calendar, "Calendar.sqlitedb"));
  cal.exec(`
    CREATE TABLE CalendarItem (
      ROWID INTEGER PRIMARY KEY,
      UUID TEXT,
      unique_identifier TEXT,
      summary TEXT
    );
    INSERT INTO CalendarItem VALUES (1, 'ITEM-UUID', 'ICS-UID', 'Dentist');
    INSERT INTO CalendarItem (ROWID, UUID, unique_identifier, summary)
      VALUES (7815, 'EVENT-UUID', 'ICS-UID-7815', 'Standup');
    CREATE TABLE Calendar (
      ROWID INTEGER PRIMARY KEY,
      UUID TEXT,
      title TEXT,
      external_id TEXT
    );
    INSERT INTO Calendar VALUES (1, 'CAL-UUID', 'Home', 'caldav-home');
  `);
  cal.close();
  return home;
}

test("read-tool ids map to EventKit aliases, and a local list name does not", () => {
  const home = seed();
  try {
    assert.deepEqual(readAliases(home, READ_LIST, "list"), ["Home"]);
    assert.deepEqual(readAliases(home, "LOCAL-LIST", "list"), []);
    assert.deepEqual(readAliases(home, "Reminders", "list"), ["LOCAL-LIST"]);
    assert.deepEqual(readAliases(home, "GONE-ID", "list"), []);
    assert.deepEqual(readAliases(home, "REM-CK", "reminder"), ["REM-EXT"]);
    assert.deepEqual(readAliases(home, "REM-EXT", "reminder"), ["REM-CK"]);
    assert.equal(readAliases(home, "REM-CK", "reminder").includes("Milk"), false);
    assert.deepEqual(readAliases(home, "ITEM-UUID", "event"), ["ICS-UID"]);
    assert.equal(readAliases(home, "ITEM-UUID", "event").includes("Dentist"), false);
    assert.deepEqual(readAliases(home, "7815", "event"), ["EVENT-UUID", "ICS-UID-7815"]);
    assert.deepEqual(readAliases(home, "2", "reminder"), ["REM-CK", "REM-EXT"]);
    assert.deepEqual(readAliases(home, "32", "reminder"), []);
    const calendar = readAliases(home, "CAL-UUID", "calendar");
    assert.equal(calendar.includes("Home"), true);
    assert.equal(calendar.includes("caldav-home"), true);
    assert.deepEqual(readAliases(home, "missing", "list"), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
