//
//  search.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { openIndex } from "../src/db.ts";
import { listAccounts, listMailboxes } from "../src/mailboxes.ts";
import { isTrashMailboxUrl, search } from "../src/search.ts";
import { findMailStore, isInsideLiveMailStore, locateMailStore } from "../src/store.ts";
import { createFixtureIndex } from "./fixture.ts";

const fixture = createFixtureIndex();
const index = openIndex(fixture.indexPath);

after(() => {
  index.close();
  rmSync(fixture.dir, { recursive: true, force: true });
});

describe("store detection", () => {
  function homeWith(...versions: string[]): string {
    const home = mkdtempSync(join(tmpdir(), "applemailmcp-home-"));
    for (const version of versions) {
      mkdirSync(join(home, "Library", "Mail", version, "MailData"), { recursive: true });
      writeFileSync(join(home, "Library", "Mail", version, "MailData", "Envelope Index"), "");
    }
    return home;
  }

  it("locates the highest V* directory rather than hard-coding one", () => {
    const home = homeWith("V9", "V11");
    try {
      assert.equal(locateMailStore(home).version, "V11");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uses a known version when it is the highest", () => {
    const home = homeWith("V9", "V10");
    try {
      assert.equal(findMailStore(home).version, "V10");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("refuses an unknown version instead of guessing at its layout (#38)", () => {
    // V10 is right there, but Mail has moved on to V11; reading the stale
    // V10 would be as wrong as guessing at V11's columns.
    const home = homeWith("V10", "V11");
    try {
      assert.throws(() => findMailStore(home), /Unknown Mail store version V11 .*knows V10/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("still guards an unknown version's index against a hardlink", () => {
    // findMailStore throws on V11; the guard must not read that as "no live
    // store" and let SQLite open a hardlink to it in place.
    const home = homeWith("V11");
    const elsewhere = mkdtempSync(join(tmpdir(), "applemailmcp-out-"));
    try {
      const link = join(elsewhere, "innocent-looking-index");
      linkSync(join(home, "Library", "Mail", "V11", "MailData", "Envelope Index"), link);
      assert.ok(isInsideLiveMailStore(link, home));
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("errors loudly when no V* directory exists", () => {
    const home = mkdtempSync(join(tmpdir(), "applemailmcp-home-"));
    mkdirSync(join(home, "Library", "Mail"), { recursive: true });
    assert.throws(() => findMailStore(home), /No V\* Mail version directory/);
    rmSync(home, { recursive: true, force: true });
  });
});

describe("search", () => {
  it("answers the Critical Alerts entitlement question", () => {
    const result = search(index, { sender: "apple.com", subject: "Critical Alerts" });
    assert.equal(result.count, 1);
    assert.equal(result.messages[0].subject, "Critical Alerts entitlement");
    assert.equal(result.messages[0].from, "Apple Developer <developer@apple.com>");
    assert.deepEqual(result.messages[0].to, ["michel@example.com"]);
    assert.equal(result.messages[0]["has-attachments"], true);
    assert.equal(result.messages[0]["body-availability"], "unknown");
    assert.equal(result.messages[0].date, "2023-11-14T22:15:00.000Z");
    assert.equal(result.note.includes("local") || result.note === "not found locally", true);
  });

  it("hides deleted messages by default", () => {
    const hidden = search(index, { subject: "Deleted noise" });
    assert.equal(hidden.count, 0);
    assert.equal(hidden.note, "not found locally");
    const shown = search(index, { subject: "Deleted noise", includeDeleted: true });
    assert.equal(shown.count, 1);
  });

  it("filters recipient, mailbox, read, flagged, and dates", () => {
    const byTo = search(index, { recipient: "michel@example.com" });
    assert.equal(byTo.count, 2);
    const inbox = search(index, { mailbox: "INBOX" });
    assert.equal(inbox.count, 2);
    const unread = search(index, { read: false });
    assert.equal(unread.count, 1);
    const flagged = search(index, { flagged: true });
    assert.equal(flagged.count, 1);
    const after = search(index, { after: 1700001000 });
    assert.equal(after.count, 1);
    assert.equal(after.messages[0].subject, "Lunch tomorrow");
  });

  it("bounds results with LIMIT default 50 and a hard cap", () => {
    const result = search(index, { limit: 1 });
    assert.equal(result.limit, 1);
    assert.equal(result.count, 1);
    const capped = search(index, { limit: 99999 });
    assert.equal(capped.limit, 1000);
  });

  it("outputs ISO-8601 dates, not raw epochs", () => {
    const result = search(index, { subject: "Lunch" });
    assert.match(result.messages[0].date ?? "", /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(typeof result.messages[0].date, "string");
  });
});

describe("list commands", () => {
  it("lists mailboxes and parses account UUIDs out of mailboxes.url", () => {
    const boxes = listMailboxes(index);
    assert.equal(boxes.length, 4);
    assert.equal(boxes[0].scheme, "imap");
    assert.equal(boxes[0].accountId, "AAA-111");
    const accounts = listAccounts(index);
    assert.deepEqual(
      accounts.map((a) => `${a.scheme}:${a.id}:${a.mailboxCount}`).sort(),
      ["imap:AAA-111:2", "imap:CCC-333:1", "local:BBB-222:1"],
    );
  });
});

describe("write protection", () => {
  it("refuses INSERT/UPDATE/DELETE against a fixture index", () => {
    assert.throws(() => index.all("INSERT INTO messages (subject, mailbox) VALUES (1, 1)"), /only SELECT/);
    assert.throws(() => {
      index.all("UPDATE messages SET read = 1");
    }, /only SELECT/);
    // The authorizer is the second line of defence if the SELECT guard is
    // bypassed, so it has to be tested with SQL that PARSES and that the guard
    // actually lets through. The previous version of this assertion used a
    // statement with a syntax error, which threw whether or not an authorizer
    // was installed — it passed with setAuthorizer deleted entirely.
    //
    // This one starts with SELECT (so assertSelect admits it) and is valid SQL,
    // but reads a pragma table-valued function, which is SQLITE_PRAGMA and not
    // in READ_ACTIONS. Only the authorizer can reject it.
    const authorized = index as unknown as { all: (sql: string) => unknown };
    assert.throws(
      () => authorized.all("SELECT * FROM pragma_table_info('messages')"),
      /not authorized/,
      "the authorizer must deny a non-read action the SELECT guard admits",
    );
    // ...while an ordinary read through the same path still works, so the
    // assertion above is not just proving the database is broken.
    const rows = authorized.all("SELECT COUNT(*) AS n FROM messages") as Array<{ n: number }>;
    assert.equal(rows[0]?.n, 3);
    const writable = new DatabaseSync(fixture.indexPath);
    const before = writable.prepare("SELECT read FROM messages WHERE ROWID = 10").get() as { read: number };
    assert.equal(before.read, 0);
    writable.close();
  });

  it("never lets SQLite open a path inside Library/Mail — it snapshots first", () => {
    const home = mkdtempSync(join(tmpdir(), "applemailmcp-livehome-"));
    const mailData = join(home, "Library", "Mail", "V10", "MailData");
    mkdirSync(mailData, { recursive: true });
    const liveIndex = join(mailData, "Envelope Index");
    writeFileSync(liveIndex, "");
    const src = createFixtureIndex();
    const copy = spawnSync("cp", [src.indexPath, liveIndex]);
    assert.equal(copy.status, 0);
    const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    const beforeHash = digest(liveIndex);
    const beforeStat = statSync(liveIndex);

    assert.equal(isInsideLiveMailStore(liveIndex, home), true);
    const snapped = openIndex(liveIndex, home);
    assert.equal(snapped.openedViaSnapshot, true);
    assert.ok(snapped.snapshotDir && !isInsideLiveMailStore(snapped.snapshotDir, home));
    const result = search(snapped, { subject: "Critical Alerts" });
    assert.equal(result.count, 1);
    snapped.close();

    const afterStat = statSync(liveIndex);
    assert.equal(afterStat.size, beforeStat.size);
    assert.equal(digest(liveIndex), beforeHash);

    rmSync(src.dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
});

describe("cli", () => {
  it("prints JSON for search against a fixture", () => {
    const ran = spawnSync(process.execPath, ["src/cli.ts", "search", "--index", fixture.indexPath, "--from", "apple.com", "--subject", "Critical Alerts"], {
      encoding: "utf8",
      cwd: join(import.meta.dirname, ".."),
    });
    assert.equal(ran.status, 0, ran.stderr);
    const body = JSON.parse(ran.stdout);
    assert.equal(body.count, 1);
    assert.equal(body.messages[0].subject, "Critical Alerts entitlement");
  });

  // #37: every value beginning with a dash used to be refused as a missing one.
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["src/cli.ts", "search", "--index", fixture.indexPath, ...args], {
      encoding: "utf8",
      cwd: join(import.meta.dirname, ".."),
    });

  it("accepts a value that begins with a single dash", () => {
    const subject = cli("--subject", "-urgent");
    assert.equal(subject.status, 0, subject.stderr);
    assert.equal(JSON.parse(subject.stdout).count, 0);
    // A negative epoch: before 1970, so nothing in the fixture matches.
    const epoch = cli("--before", "-86400");
    assert.equal(epoch.status, 0, epoch.stderr);
    assert.equal(JSON.parse(epoch.stdout).count, 0);
  });

  it("still refuses a following flag as a value, and points at the = form", () => {
    const ran = cli("--subject", "--limit", "5");
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /missing value for --subject \(use --subject=--limit/);
  });

  it("takes any value through --option=value", () => {
    const ran = cli("--subject=Critical Alerts", "--limit=1");
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(JSON.parse(ran.stdout).messages[0].subject, "Critical Alerts entitlement");
    const dashed = cli("--subject=--limit");
    assert.equal(dashed.status, 0, dashed.stderr);
  });

  it("refuses a negative or fractional count instead of clamping it downstream", () => {
    for (const [flag, value, min] of [
      ["--limit", "-5", 1],
      ["--limit", "0", 1],
      ["--limit", "1.5", 1],
      ["--id", "-1", 1],
      ["--offset", "-3", 0],
      ["--max-body", "-5", 1],
    ] as const) {
      const ran = cli(flag, value);
      assert.equal(ran.status, 1, `${flag} ${value} was accepted`);
      assert.match(ran.stderr, new RegExp(`${flag} must be a whole number of at least ${min}`));
    }
  });

  it("refuses a value on a flag that takes none", () => {
    const ran = cli("--unread=yes");
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /--unread takes no value/);
  });
});

describe("Trash mailboxes and includeDeleted (#73)", () => {
  const trashFixture = createFixtureIndex();
  const db = new DatabaseSync(trashFixture.indexPath);
  db.exec(`
    INSERT INTO subjects (ROWID, subject) VALUES (60, 'Upwork job digest'), (61, 'Gmail job digest');
    INSERT INTO mailboxes (ROWID, url, total_count, unread_count) VALUES
      (60, 'imap://AAA-111/Deleted%20Messages', 1, 0),
      (61, 'imap://CCC-333/%5BGmail%5D/Trash', 1, 0);
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size) VALUES
      (60, 1, 60, 1700009000, 1700009000, 60, 1, 0, 0, 160, 10),
      (61, 1, 61, 1700009100, 1700009100, 61, 1, 0, 0, 161, 10);
  `);
  db.close();
  const trashIndex = openIndex(trashFixture.indexPath);
  after(() => {
    trashIndex.close();
    rmSync(trashFixture.dir, { recursive: true, force: true });
  });

  it("leaves Trash out of a plain search, as it does deleted messages", () => {
    const ids = search(trashIndex, { subject: "job digest" }).messages.map((m) => m.id);
    assert.deepEqual(ids, []);
  });

  it("brings Trash back with includeDeleted", () => {
    const ids = search(trashIndex, { subject: "job digest", includeDeleted: true }).messages.map((m) => m.id);
    assert.deepEqual(ids.sort(), [60, 61]);
  });

  it("searches a Trash the caller names, without includeDeleted", () => {
    const ids = search(trashIndex, { mailbox: "Deleted Messages" }).messages.map((m) => m.id);
    assert.deepEqual(ids, [60]);
  });

  it("still finds a message in the Trash by id or conversation", () => {
    assert.equal(search(trashIndex, { id: 60 }).count, 1);
    assert.equal(search(trashIndex, { conversationId: 161 }).count, 1);
  });

  it("does not take an ordinary mailbox for a Trash", () => {
    assert.equal(isTrashMailboxUrl("imap://AAA-111/INBOX"), false);
    assert.equal(isTrashMailboxUrl("imap://AAA-111/Trash%20talk"), false);
    assert.equal(isTrashMailboxUrl("imap://AAA-111/Deleted%20Messages"), true);
    assert.equal(isTrashMailboxUrl("imap://CCC-333/%5BGmail%5D/Trash"), true);
  });
});

describe("afterId polling cursor (#31)", () => {
  // The shared fixture: 10 and 11 are live, 12 is deleted and the highest id.
  const ids = (result: ReturnType<typeof search>) => result.messages.map((m) => m.id);
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["src/cli.ts", "search", "--index", fixture.indexPath, ...args], {
      encoding: "utf8",
      cwd: join(import.meta.dirname, ".."),
    });

  it("returns only newer ids, oldest first, with the cursor for the next poll", () => {
    const result = search(index, { afterId: 0 });
    // 11 was received after 10, so date order would put it first; the cursor
    // needs id order instead.
    assert.deepEqual(ids(result), [10, 11]);
    assert.equal(result.nextAfterId, 11);
    assert.equal(result.cursorWarning, undefined);
    assert.deepEqual(ids(search(index, { afterId: 10 })), [11]);
  });

  it("pages forward without a gap when a poll hits its limit", () => {
    const first = search(index, { afterId: 0, limit: 1 });
    assert.deepEqual(ids(first), [10]);
    const second = search(index, { afterId: first.nextAfterId, limit: 1 });
    assert.deepEqual(ids(second), [11]);
  });

  it("keeps the cursor where it was when nothing new matched", () => {
    const result = search(index, { afterId: 11 });
    assert.equal(result.count, 0);
    assert.equal(result.nextAfterId, 11);
    // 12 exists, deleted: the cursor is not past the index, so no warning.
    assert.equal(result.cursorWarning, undefined);
  });

  it("warns when the cursor is past the newest id, as after an index rebuild", () => {
    const result = search(index, { afterId: 5000 });
    assert.equal(result.count, 0);
    assert.equal(result.nextAfterId, 5000);
    assert.match(result.cursorWarning ?? "", /past the newest message in the index \(12\).*rebuilt/);
  });

  it("does not mistake purged newest rows, or an emptied index, for a rebuild", () => {
    // Its own fixture, as rows are hard-deleted: max(ROWID) falls to 10 but
    // ids 11 and 12 were handed out, so a cursor of 12 is still good.
    const purged = createFixtureIndex();
    try {
      const db = new DatabaseSync(purged.indexPath);
      db.exec(`DELETE FROM messages WHERE ROWID IN (11, 12)`);
      db.close();
      const purgedIndex = openIndex(purged.indexPath);
      try {
        assert.equal(search(purgedIndex, { afterId: 12 }).cursorWarning, undefined);
        assert.match(search(purgedIndex, { afterId: 13 }).cursorWarning ?? "", /index \(12\)/);
      } finally {
        purgedIndex.close();
      }
      const emptied = new DatabaseSync(purged.indexPath);
      emptied.exec(`DELETE FROM messages`);
      emptied.close();
      const emptiedIndex = openIndex(purged.indexPath);
      try {
        const result = search(emptiedIndex, { afterId: 12 });
        assert.equal(result.count, 0);
        assert.equal(result.nextAfterId, 12);
        assert.equal(result.cursorWarning, undefined);
      } finally {
        emptiedIndex.close();
      }
    } finally {
      rmSync(purged.dir, { recursive: true, force: true });
    }
  });

  it("combines with the other filters", () => {
    assert.deepEqual(ids(search(index, { afterId: 0, sender: "friend@" })), [11]);
    assert.deepEqual(ids(search(index, { afterId: 0, includeDeleted: true })), [10, 11, 12]);
  });

  it("leaves a search without afterId as it was: newest first, no cursor fields", () => {
    const result = search(index, {});
    assert.deepEqual(ids(result), [11, 10]);
    assert.equal("nextAfterId" in result, false);
    assert.equal("cursorWarning" in result, false);
  });

  it("is --after-id on the CLI", () => {
    const ran = cli("--after-id", "10");
    assert.equal(ran.status, 0, ran.stderr);
    const body = JSON.parse(ran.stdout);
    assert.deepEqual(body.messages.map((m: { id: number }) => m.id), [11]);
    assert.equal(body.nextAfterId, 11);
    const bad = cli("--after-id", "-1");
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /--after-id must be a whole number of at least 0/);
  });
});
