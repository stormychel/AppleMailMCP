//
//  store-guards.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 09/09/2026.
//
//  Regression for #45: the live-store guards compared the inode of the main
//  database only, so a hardlink to a -wal or -shm from outside the store tree
//  was not recognised as live and an explicit --index/--db pointing at it
//  skipped the snapshot.
//

import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { isInsideLiveCalendarStore } from "../src/calendar/store.ts";
import { openIndex } from "../src/db.ts";
import { isInsideLiveMessagesStore } from "../src/messages/store.ts";
import { isInsideLiveNotesStore } from "../src/notes/store.ts";
import { isInsideLiveRemindersStore } from "../src/reminders/store.ts";
import { isInsideLiveMailStore, sharesInodeWith, sqliteFamily } from "../src/store.ts";

const scratch: string[] = [];

after(() => {
  for (const dir of scratch) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

/** The sidecars SQLite keeps beside a live database, as bare suffixes. */
const SIDECARS = ["-wal", "-shm"] as const;

type Guard = (path: string, home: string) => boolean;

type StoreCase = {
  label: string;
  guard: Guard;
  /** Lays out a store under `home` and returns the main database path. */
  build: (home: string) => string;
};

const STORES: StoreCase[] = [
  {
    label: "mail",
    guard: isInsideLiveMailStore,
    build: (home) => {
      const mailData = join(home, "Library", "Mail", "V10", "MailData");
      mkdirSync(mailData, { recursive: true });
      return join(mailData, "Envelope Index");
    },
  },
  {
    label: "calendar",
    guard: isInsideLiveCalendarStore,
    build: (home) => {
      const root = join(home, "Library", "Group Containers", "group.com.apple.calendar");
      mkdirSync(root, { recursive: true });
      return join(root, "Calendar.sqlitedb");
    },
  },
  {
    label: "messages",
    guard: isInsideLiveMessagesStore,
    build: (home) => {
      const root = join(home, "Library", "Messages");
      mkdirSync(root, { recursive: true });
      return join(root, "chat.db");
    },
  },
  {
    label: "reminders",
    guard: isInsideLiveRemindersStore,
    build: (home) => {
      const root = join(
        home,
        "Library",
        "Group Containers",
        "group.com.apple.reminders",
        "Container_v1",
        "Stores",
      );
      mkdirSync(root, { recursive: true });
      // A second account's store sorts first, so a guard that only checked
      // the first file it found would miss this one.
      writeFileSync(join(root, "Data-0000-first.sqlite"), "");
      return join(root, "Data-ACCOUNT.sqlite");
    },
  },
  {
    label: "notes",
    guard: isInsideLiveNotesStore,
    build: (home) => {
      const root = join(home, "Library", "Group Containers", "group.com.apple.notes");
      mkdirSync(root, { recursive: true });
      return join(root, "NoteStore.sqlite");
    },
  },
];

for (const store of STORES) {
  describe(`${store.label} live-store guard`, () => {
    /** A store with all its sidecars present, plus somewhere to link them to. */
    function liveStore(): { home: string; db: string; elsewhere: string } {
      const home = tempDir(`applemailmcp-${store.label}-home-`);
      const db = store.build(home);
      writeFileSync(db, "");
      for (const suffix of SIDECARS) {
        writeFileSync(`${db}${suffix}`, "");
      }
      return { home, db, elsewhere: tempDir(`applemailmcp-${store.label}-out-`) };
    }

    it("recognises a hardlink to the main database", () => {
      const { home, db, elsewhere } = liveStore();
      const link = join(elsewhere, "innocent-looking-db");
      linkSync(db, link);
      assert.ok(store.guard(link, home), "hardlink to the database bypassed the guard");
    });

    for (const suffix of SIDECARS) {
      it(`recognises a hardlink to ${suffix}`, () => {
        // The regression. A -wal holds pages that have not been checkpointed
        // into the main file, so it is as much the live store as the file it
        // belongs to — but only the main file's inode used to be compared.
        const { home, db, elsewhere } = liveStore();
        const link = join(elsewhere, `innocent-looking${suffix}`);
        linkSync(`${db}${suffix}`, link);
        assert.ok(store.guard(link, home), `hardlink to ${suffix} bypassed the guard`);
      });
    }

    it("still rejects an unrelated file outside the store", () => {
      // The positive control. Without it every assertion above is satisfied by
      // a guard that returns true unconditionally.
      const { home, elsewhere } = liveStore();
      const unrelated = join(elsewhere, "unrelated");
      writeFileSync(unrelated, "");
      assert.ok(!store.guard(unrelated, home));
    });

    it("still rejects a hardlink to a file that merely sits near the store", () => {
      // Also a control, and a sharper one: this file has nlink >= 2, so it gets
      // past the cheap early-out and is compared against the whole family.
      const { home, elsewhere } = liveStore();
      const neighbour = join(elsewhere, "neighbour");
      writeFileSync(neighbour, "");
      const link = join(elsewhere, "neighbour-link");
      linkSync(neighbour, link);
      assert.ok(!store.guard(link, home));
    });

    it("recognises the store's own files directly, not only through a link", () => {
      const { home, db } = liveStore();
      assert.ok(store.guard(db, home));
      for (const suffix of SIDECARS) {
        assert.ok(store.guard(`${db}${suffix}`, home));
      }
    });

    it("holds when the sidecars do not exist", () => {
      // A store checkpointed and closed has no -wal at all. A missing family
      // member must not stop the others being compared.
      const home = tempDir(`applemailmcp-${store.label}-bare-`);
      const db = store.build(home);
      writeFileSync(db, "");
      const elsewhere = tempDir(`applemailmcp-${store.label}-bare-out-`);
      const link = join(elsewhere, "link-to-db");
      linkSync(db, link);
      assert.ok(store.guard(link, home));
    });
  });
}

describe("openIndex, end to end", () => {
  it("snapshots a hardlinked sidecar instead of opening it in place", () => {
    // The guard exists to keep SQLite off the live store, so the check that
    // matters is the one openIndex actually makes. A valid database is written
    // to the -wal path here because the guard cares about the inode, not the
    // contents, and this lets the file be opened either way — so the assertion
    // is about *how* it was opened, not whether it could be.
    const home = tempDir("applemailmcp-openindex-home-");
    const mailData = join(home, "Library", "Mail", "V10", "MailData");
    mkdirSync(mailData, { recursive: true });
    const index = join(mailData, "Envelope Index");
    writeFileSync(index, "");

    const wal = `${index}-wal`;
    const seed = new DatabaseSync(wal);
    seed.exec("CREATE TABLE messages (ROWID INTEGER PRIMARY KEY)");
    seed.close();

    const elsewhere = tempDir("applemailmcp-openindex-out-");
    const link = join(elsewhere, "innocent-looking-wal");
    linkSync(wal, link);

    const opened = openIndex(link, home);
    try {
      assert.equal(
        opened.openedViaSnapshot,
        true,
        "SQLite opened a hardlink to the live store's -wal directly",
      );
    } finally {
      opened.close();
    }
  });

  it("still opens an unrelated database in place", () => {
    // Control: if everything were snapshotted this test would pass with the
    // guard broken wide open.
    const home = tempDir("applemailmcp-openindex-home2-");
    const mailData = join(home, "Library", "Mail", "V10", "MailData");
    mkdirSync(mailData, { recursive: true });
    writeFileSync(join(mailData, "Envelope Index"), "");

    const elsewhere = tempDir("applemailmcp-openindex-out2-");
    const other = join(elsewhere, "unrelated.db");
    const seed = new DatabaseSync(other);
    seed.exec("CREATE TABLE messages (ROWID INTEGER PRIMARY KEY)");
    seed.close();

    const opened = openIndex(other, home);
    try {
      assert.equal(opened.openedViaSnapshot, false);
    } finally {
      opened.close();
    }
  });
});

describe("sqliteFamily", () => {
  it("names the database and every sidecar SQLite may keep beside it", () => {
    assert.deepEqual(sqliteFamily("/x/chat.db"), [
      "/x/chat.db",
      "/x/chat.db-wal",
      "/x/chat.db-shm",
      "/x/chat.db-journal",
    ]);
  });
});

describe("sharesInodeWith", () => {
  it("checks every file in the family, not just the first", () => {
    const dir = tempDir("applemailmcp-family-");
    const a = join(dir, "a");
    const b = join(dir, "b");
    writeFileSync(a, "");
    writeFileSync(b, "");
    const link = join(dir, "link-to-b");
    linkSync(b, link);
    assert.ok(sharesInodeWith(link, () => [a, b]));
    assert.ok(!sharesInodeWith(link, () => [a]));
  });

  it("skips a missing family member rather than giving up on the rest", () => {
    const dir = tempDir("applemailmcp-missing-");
    const real = join(dir, "real");
    writeFileSync(real, "");
    const link = join(dir, "link");
    linkSync(real, link);
    assert.ok(sharesInodeWith(link, () => [join(dir, "absent"), real]));
  });

  it("rejects a single-link file without consulting the family at all", () => {
    const dir = tempDir("applemailmcp-nlink-");
    const lonely = join(dir, "lonely");
    writeFileSync(lonely, "");
    let consulted = false;
    assert.ok(
      !sharesInodeWith(lonely, () => {
        consulted = true;
        return [lonely];
      }),
    );
    assert.equal(consulted, false, "the early-out should short-circuit before resolving the store");
  });

  it("returns false when the store cannot be located", () => {
    const dir = tempDir("applemailmcp-nostore-");
    const real = join(dir, "real");
    writeFileSync(real, "");
    linkSync(real, join(dir, "link"));
    assert.ok(
      !sharesInodeWith(join(dir, "link"), () => {
        throw new Error("store not found");
      }),
    );
  });
});
