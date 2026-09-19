//
//  reminders.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

// Bare-date bounds mean a local day, so the zone is pinned before anything
// reads the clock: the timed fixture reminder is on the 21st in UTC and on the
// 22nd here, which is the case the range logic has to get right.
process.env.TZ = "Europe/Brussels";

import assert from "node:assert/strict";
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { parseRangeBound } from "../src/calendar/format.ts";
import { getReminder, listReminderLists, searchReminders } from "../src/reminders/reminders.ts";
import { openRemindersSession, type RemindersSession } from "../src/reminders/session.ts";
import { createRemindersFixture, LIST_IDS, REMINDER_IDS } from "./reminders-fixture.ts";

const fixture = createRemindersFixture();

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

function withSession<T>(fn: (session: RemindersSession) => T, dbPaths = fixture.dbPaths): T {
  const session = openRemindersSession({ dbPaths });
  try {
    return fn(session);
  } finally {
    session.close();
  }
}

const titles = (rows: { title: string | null }[]) => rows.map((row) => row.title);

describe("session", () => {
  it("skips a store without the list table and says so", () => {
    withSession((session) => {
      assert.equal(session.sources.length, 2);
      assert.deepEqual(session.skipped, [
        { file: "Data-local.sqlite", reason: "missing tables ZREMCDBASELIST, ZREMCDOBJECT, Z_PRIMARYKEY" },
      ]);
      assert.deepEqual(listReminderLists(session).skippedStores, session.skipped);
    });
  });

  it("fails when no store is readable rather than returning nothing", () => {
    assert.throws(() => openRemindersSession({ dbPaths: [fixture.legacyPath] }), /No readable Reminders store/);
  });

  it("names a missing column instead of guessing", () => {
    const drifted = join(fixture.dir, "Data-DRIFT.sqlite");
    copyFileSync(fixture.localPath, drifted);
    const db = new DatabaseSync(drifted);
    db.exec("ALTER TABLE ZREMCDREMINDER DROP COLUMN ZFLAGGED");
    db.close();
    assert.throws(() => openRemindersSession({ dbPaths: [drifted] }), /ZREMCDREMINDER\.ZFLAGGED/);
  });

  it("opens fixtures in place, not through a snapshot", () => {
    withSession((session) => {
      assert.ok(session.sources.every((source) => !source.index.openedViaSnapshot));
    });
  });
});

describe("listReminderLists", () => {
  it("lists every store's lists, without deleted lists or folders", () => {
    const result = withSession(listReminderLists);
    assert.deepEqual(
      result.lists.map((l) => `${l.account}/${l.name}`),
      ["Local/Reminders", "iCloud/Shopping", "iCloud/Travel"],
    );
  });

  it("counts open and completed reminders, ignoring deleted ones", () => {
    const result = withSession(listReminderLists);
    const shopping = result.lists.find((l) => l.id === LIST_IDS.shopping);
    // Milk, Pay rent, Call plumber open; stamps and Old task done; Ghost deleted.
    assert.deepEqual([shopping?.openCount, shopping?.completedCount], [3, 2]);
  });

  it("resolves the account through its own entity number in each store", () => {
    // The two stores number REMCDAccount 14 and 20, and each has a decoy
    // object at Z_PK 2 on another entity.
    const result = withSession(listReminderLists);
    assert.deepEqual(new Set(result.lists.map((l) => l.account)), new Set(["Local", "iCloud"]));
  });
});

describe("searchReminders", () => {
  it("returns open reminders by default, soonest due first and undated last, across stores", () => {
    const result = withSession((s) => searchReminders(s));
    assert.deepEqual(titles(result.reminders), [
      "Local chore",
      "Pay rent",
      "Call plumber",
      // Undated, newest first.
      "Milk",
      "100% done soon",
      "Renew passport",
      "Passport",
      "Pack bags",
    ]);
  });

  it("excludes deleted reminders and reminders in deleted lists", () => {
    const result = withSession((s) => searchReminders(s, { text: "milk", status: "all" }));
    assert.deepEqual(titles(result.reminders), ["Milk"]);
  });

  it("merges stores by the global order when the limit cuts", () => {
    // Local chore is in the second store and due first; a per-store cut that
    // was merged wrongly would return Pay rent.
    const result = withSession((s) => searchReminders(s, { limit: 1 }));
    assert.deepEqual(titles(result.reminders), ["Local chore"]);
  });

  it("orders completed reminders by completion, newest first", () => {
    const result = withSession((s) => searchReminders(s, { status: "completed" }));
    assert.deepEqual(titles(result.reminders), ["Buy stamps", "Old task", "Done, date unknown"]);
    assert.equal(result.reminders[0].completionDate, "2026-09-10T09:00:00.000Z");
  });

  it("puts a completion without a date last, even when the limit cuts", () => {
    const result = withSession((s) => searchReminders(s, { status: "completed", limit: 1 }));
    assert.deepEqual(titles(result.reminders), ["Buy stamps"]);
  });

  it("matches notes as well as titles, case-insensitively, with a snippet", () => {
    const result = withSession((s) => searchReminders(s, { text: "SKIMMED" }));
    assert.deepEqual(titles(result.reminders), ["Milk"]);
    assert.equal(result.reminders[0].notesSnippet, "Semi-skimmed 2 litres");
  });

  it("treats LIKE wildcards in the text literally", () => {
    const result = withSession((s) => searchReminders(s, { text: "100%" }));
    assert.deepEqual(titles(result.reminders), ["100% done soon"]);
    const none = withSession((s) => searchReminders(s, { text: "_" }));
    assert.equal(none.count, 0);
  });

  it("filters by list name or list id", () => {
    const byName = withSession((s) => searchReminders(s, { list: "trav" }));
    const byId = withSession((s) => searchReminders(s, { list: LIST_IDS.travel.toLowerCase() }));
    assert.deepEqual(titles(byName.reminders), ["100% done soon", "Renew passport", "Passport", "Pack bags"]);
    assert.deepEqual(titles(byId.reminders), titles(byName.reminders));
  });

  it("filters by flag and maps priority", () => {
    const result = withSession((s) => searchReminders(s, { flagged: true }));
    assert.deepEqual(titles(result.reminders), ["Renew passport"]);
    assert.equal(result.reminders[0].priority, "high");
    const all = withSession((s) => searchReminders(s));
    const byTitle = new Map(all.reminders.map((r) => [r.title, r.priority]));
    assert.equal(byTitle.get("100% done soon"), "medium");
    assert.equal(byTitle.get("Local chore"), "low");
    assert.equal(byTitle.get("Milk"), null);
  });

  it("returns an all-day due date as a date and a timed one as an instant with its zone", () => {
    const result = withSession((s) => searchReminders(s, { text: "rent" }));
    assert.equal(result.reminders[0].dueDate, "2026-09-21");
    assert.equal(result.reminders[0].allDay, true);
    assert.equal(result.reminders[0].timeZone, null);
    const timed = withSession((s) => searchReminders(s, { text: "plumber" }));
    assert.equal(timed.reminders[0].dueDate, "2026-09-21T22:30:00.000Z");
    assert.equal(timed.reminders[0].timeZone, "Europe/Brussels");
  });

  const day = (value: string) =>
    withSession((s) =>
      titles(
        searchReminders(s, {
          dueFrom: parseRangeBound(value, "from"),
          dueTo: parseRangeBound(value, "to"),
        }).reminders,
      ),
    );

  function inZone<T>(zone: string, fn: () => T): T {
    const saved = process.env.TZ;
    process.env.TZ = zone;
    try {
      return fn();
    } finally {
      process.env.TZ = saved;
    }
  }

  it("applies a bare-date range by local day east of Greenwich", () => {
    // Pay rent is all-day on the 21st. Call plumber is 22:30 UTC on the 21st,
    // which is 00:30 on the 22nd in Brussels.
    assert.deepEqual(day("2026-09-21"), ["Pay rent"]);
    assert.deepEqual(day("2026-09-22"), ["Call plumber"]);
    assert.deepEqual(day("2026-09-20"), ["Local chore"]);
  });

  it("applies a bare-date range by local day west of Greenwich", () => {
    // The case an instant comparison gets wrong: the 21st in Los Angeles
    // starts at 07:00 UTC, after the UTC midnight Pay rent is stored at. Call
    // plumber is 15:30 on the 21st there.
    inZone("America/Los_Angeles", () => {
      assert.deepEqual(day("2026-09-21"), ["Pay rent", "Call plumber"]);
      assert.deepEqual(day("2026-09-20"), ["Local chore"]);
    });
  });

  it("leaves undated reminders out of any due range", () => {
    const result = withSession((s) =>
      searchReminders(s, { dueFrom: parseRangeBound("2000-01-01", "from") }),
    );
    assert.deepEqual(titles(result.reminders), ["Local chore", "Pay rent", "Call plumber"]);
  });

  it("says not found locally on an empty result", () => {
    const result = withSession((s) => searchReminders(s, { text: "no such thing" }));
    assert.equal(result.count, 0);
    assert.equal(result.note, "not found locally");
  });
});

describe("getReminder", () => {
  it("returns full notes and subtasks", () => {
    const result = withSession((s) => getReminder(s, REMINDER_IDS.packBags));
    assert.equal(result.title, "Pack bags");
    assert.deepEqual(titles(result.subtasks), ["Passport"]);
    assert.equal(result.subtasks[0].parentId, REMINDER_IDS.packBags);
    const milk = withSession((s) => getReminder(s, REMINDER_IDS.milk));
    assert.equal(milk.notes, "Semi-skimmed\n  2 litres");
    assert.equal(milk.list, "Shopping");
    assert.equal(milk.account, "iCloud");
  });

  it("finds a reminder in any store and accepts lowercase or undashed ids", () => {
    const local = withSession((s) => getReminder(s, REMINDER_IDS.localChore.toLowerCase().replace(/-/g, "")));
    assert.equal(local.title, "Local chore");
    assert.equal(local.id, REMINDER_IDS.localChore);
  });

  it("does not return a deleted reminder", () => {
    assert.throws(() => withSession((s) => getReminder(s, REMINDER_IDS.ghost)), /not found locally/);
  });

  it("rejects something that is not a UUID", () => {
    assert.throws(() => withSession((s) => getReminder(s, "42")), /Invalid reminder id/);
  });
});
