//
//  reminders-fixture.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APPLE_EPOCH_OFFSET } from "../src/calendar/format.ts";

export type RemindersFixture = {
  dir: string;
  /** The iCloud-shaped store, the Local one, then a legacy one to be skipped. */
  dbPaths: string[];
  icloudPath: string;
  localPath: string;
  legacyPath: string;
};

/** ISO-8601 (UTC) to Core Data reference-date seconds. */
export function apple(iso: string): number {
  return Date.parse(iso) / 1000 - APPLE_EPOCH_OFFSET;
}

export const REMINDER_IDS = {
  milk: "11111111-0000-4000-8000-000000000001",
  rent: "11111111-0000-4000-8000-000000000002",
  plumber: "11111111-0000-4000-8000-000000000003",
  stamps: "11111111-0000-4000-8000-000000000004",
  oldTask: "11111111-0000-4000-8000-000000000005",
  ghost: "11111111-0000-4000-8000-000000000006",
  orphanOfDeletedList: "11111111-0000-4000-8000-000000000007",
  packBags: "11111111-0000-4000-8000-000000000008",
  passport: "11111111-0000-4000-8000-000000000009",
  renew: "11111111-0000-4000-8000-00000000000A",
  percent: "11111111-0000-4000-8000-00000000000B",
  undatedDone: "11111111-0000-4000-8000-00000000000C",
  localChore: "22222222-0000-4000-8000-000000000001",
} as const;

export const LIST_IDS = {
  shopping: "AAAAAAAA-0000-4000-8000-000000000001",
  travel: "AAAAAAAA-0000-4000-8000-000000000002",
  deletedTravel: "AAAAAAAA-0000-4000-8000-000000000003",
  folder: "AAAAAAAA-0000-4000-8000-000000000004",
  localReminders: "BBBBBBBB-0000-4000-8000-000000000001",
} as const;

const SCHEMA = `
  CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);
  CREATE TABLE ZREMCDOBJECT (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZNAME VARCHAR, ZTYPE INTEGER);
  CREATE TABLE ZREMCDBASELIST (
    Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, ZIDENTIFIER BLOB, ZNAME VARCHAR, ZACCOUNT INTEGER,
    ZISGROUP INTEGER, ZMARKEDFORDELETION INTEGER
  );
  CREATE TABLE ZREMCDREMINDER (
    Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER BLOB, ZTITLE VARCHAR, ZNOTES VARCHAR, ZCOMPLETED INTEGER,
    ZCOMPLETIONDATE TIMESTAMP, ZDUEDATE TIMESTAMP, ZALLDAY INTEGER, ZTIMEZONE VARCHAR,
    ZPRIORITY INTEGER, ZFLAGGED INTEGER, ZCREATIONDATE TIMESTAMP, ZLASTMODIFIEDDATE TIMESTAMP,
    ZLIST INTEGER, ZPARENTREMINDER INTEGER, ZACCOUNT INTEGER, ZMARKEDFORDELETION INTEGER
  );
`;

type Reminder = {
  pk: number;
  id: string;
  title: string;
  list: number | null;
  notes?: string;
  completed?: string;
  /** Completed, but with ZCOMPLETIONDATE NULL — the column permits it. */
  completedUndated?: boolean;
  due?: string;
  allDay?: boolean;
  tz?: string;
  priority?: number;
  flagged?: boolean;
  created: string;
  parent?: number;
  deleted?: boolean;
};

function uuidBlob(id: string): Uint8Array {
  return new Uint8Array(Buffer.from(id.replace(/-/g, ""), "hex"));
}

function seedStore(
  path: string,
  entities: { list: number; account: number },
  account: string,
  lists: { pk: number; id: string; name: string; deleted?: boolean; group?: boolean }[],
  reminders: Reminder[],
): void {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const ent = db.prepare("INSERT INTO Z_PRIMARYKEY (Z_ENT, Z_NAME, Z_SUPER, Z_MAX) VALUES (?, ?, 0, 0)");
  ent.run(entities.list, "REMCDList");
  ent.run(entities.account, "REMCDAccount");
  // A decoy with the account's name on a different entity: the account join
  // has to filter on Z_ENT, not just on Z_PK.
  ent.run(entities.account + 1, "REMCDHashtag");
  db.prepare("INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZNAME, ZTYPE) VALUES (1, ?, ?, 2)").run(
    entities.account,
    account,
  );
  db.prepare("INSERT INTO ZREMCDOBJECT (Z_PK, Z_ENT, ZNAME) VALUES (2, ?, 'not-an-account')").run(
    entities.account + 1,
  );

  const list = db.prepare(
    "INSERT INTO ZREMCDBASELIST (Z_PK, Z_ENT, ZIDENTIFIER, ZNAME, ZACCOUNT, ZISGROUP, ZMARKEDFORDELETION) VALUES (?, ?, ?, ?, 1, ?, ?)",
  );
  for (const l of lists) {
    list.run(l.pk, entities.list, uuidBlob(l.id), l.name, l.group ? 1 : 0, l.deleted ? 1 : 0);
  }

  const insert = db.prepare(`
    INSERT INTO ZREMCDREMINDER (
      Z_PK, ZIDENTIFIER, ZTITLE, ZNOTES, ZCOMPLETED, ZCOMPLETIONDATE, ZDUEDATE, ZALLDAY, ZTIMEZONE,
      ZPRIORITY, ZFLAGGED, ZCREATIONDATE, ZLASTMODIFIEDDATE, ZLIST, ZPARENTREMINDER, ZACCOUNT,
      ZMARKEDFORDELETION
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`);
  for (const r of reminders) {
    insert.run(
      r.pk,
      uuidBlob(r.id),
      r.title,
      r.notes ?? null,
      r.completed || r.completedUndated ? 1 : 0,
      r.completed ? apple(r.completed) : null,
      r.due ? apple(r.due) : null,
      r.allDay ? 1 : 0,
      r.tz ?? null,
      r.priority ?? 0,
      r.flagged ? 1 : 0,
      apple(r.created),
      apple(r.created),
      r.list,
      r.parent ?? null,
      r.deleted ? 1 : 0,
    );
  }
  db.close();
}

/**
 * Two readable stores with deliberately different entity numbers, so a query
 * that hard-coded either one would return the wrong account or no lists, plus
 * a legacy store with no ZREMCDBASELIST, shaped like `Data-local.sqlite`.
 *
 * All-day due dates sit at UTC midnight with no zone, as remindd writes them;
 * the timed one is 22:30 UTC, which is already the next day in Brussels.
 */
export function createRemindersFixture(): RemindersFixture {
  const dir = mkdtempSync(join(tmpdir(), "applemailmcp-reminders-"));
  const icloudPath = join(dir, "Data-ICLOUD.sqlite");
  const localPath = join(dir, "Data-LOCAL-ACCOUNT.sqlite");
  const legacyPath = join(dir, "Data-local.sqlite");

  seedStore(
    icloudPath,
    { list: 3, account: 14 },
    "iCloud",
    [
      { pk: 1, id: LIST_IDS.shopping, name: "Shopping" },
      { pk: 2, id: LIST_IDS.travel, name: "Travel" },
      { pk: 3, id: LIST_IDS.deletedTravel, name: "Travel", deleted: true },
      { pk: 4, id: LIST_IDS.folder, name: "Folder", group: true },
    ],
    [
      { pk: 1, id: REMINDER_IDS.milk, title: "Milk", list: 1, notes: "Semi-skimmed\n  2 litres", created: "2026-09-01T08:00:00Z" },
      { pk: 2, id: REMINDER_IDS.rent, title: "Pay rent", list: 1, due: "2026-09-21T00:00:00Z", allDay: true, created: "2026-08-01T08:00:00Z" },
      { pk: 3, id: REMINDER_IDS.plumber, title: "Call plumber", list: 1, due: "2026-09-21T22:30:00Z", tz: "Europe/Brussels", created: "2026-08-02T08:00:00Z" },
      { pk: 4, id: REMINDER_IDS.stamps, title: "Buy stamps", list: 1, completed: "2026-09-10T09:00:00Z", created: "2026-08-03T08:00:00Z" },
      { pk: 5, id: REMINDER_IDS.oldTask, title: "Old task", list: 1, completed: "2026-09-01T09:00:00Z", created: "2026-07-01T08:00:00Z" },
      { pk: 6, id: REMINDER_IDS.ghost, title: "Ghost milk", list: 1, deleted: true, created: "2026-09-02T08:00:00Z" },
      { pk: 7, id: REMINDER_IDS.orphanOfDeletedList, title: "Lost milk", list: 3, created: "2026-09-03T08:00:00Z" },
      { pk: 8, id: REMINDER_IDS.packBags, title: "Pack bags", list: 2, created: "2026-08-20T08:00:00Z" },
      { pk: 9, id: REMINDER_IDS.passport, title: "Passport", list: 2, parent: 8, created: "2026-08-21T08:00:00Z" },
      { pk: 10, id: REMINDER_IDS.renew, title: "Renew passport", list: 2, priority: 1, flagged: true, created: "2026-08-22T08:00:00Z" },
      { pk: 11, id: REMINDER_IDS.percent, title: "100% done soon", list: 2, priority: 5, created: "2026-08-23T08:00:00Z" },
    ],
  );

  seedStore(
    localPath,
    { list: 5, account: 20 },
    "Local",
    [{ pk: 1, id: LIST_IDS.localReminders, name: "Reminders" }],
    [
      // In the second store on purpose: the merge, not a single store's SQL,
      // is what has to put it last.
      { pk: 2, id: REMINDER_IDS.undatedDone, title: "Done, date unknown", list: 1, completedUndated: true, created: "2026-08-06T08:00:00Z" },
      { pk: 1, id: REMINDER_IDS.localChore, title: "Local chore", list: 1, due: "2026-09-20T00:00:00Z", allDay: true, priority: 9, created: "2026-08-05T08:00:00Z" },
    ],
  );

  const legacy = new DatabaseSync(legacyPath);
  legacy.exec("CREATE TABLE ZREMCDREMINDER (Z_PK INTEGER PRIMARY KEY, ZTITLE VARCHAR)");
  legacy.close();

  return { dir, dbPaths: [icloudPath, localPath, legacyPath], icloudPath, localPath, legacyPath };
}
