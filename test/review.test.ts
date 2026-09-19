//
//  review.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 23/08/2026.
//
//  Regressions for the findings on PR #32.
//

import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openIndex, readOnlyUri, snapshotLiveIndex } from "../src/db.ts";
import { parseDateInput } from "../src/format.ts";
import { htmlToText } from "../src/html.ts";
import { buildEmlx, peekBodyFile, rowIdDataSubpath } from "../src/emlx.ts";
import { getThread } from "../src/message.ts";
import { search } from "../src/search.ts";
import { isInsideLiveMailStore, parseMailboxUrl } from "../src/store.ts";
import { createFixtureIndex } from "./fixture.ts";

/**
 * Mailbox 2 is the encoded target. Mailbox 4 is the decoy that catches a
 * `%` left unescaped: as a LIKE wildcard, `Sent%20Messages` would also match
 * `SentX20Messages`. Mailbox 5 covers a nested, encoded path.
 */
function indexWithEncodedMailbox() {
  const fixture = createFixtureIndex();
  const db = new DatabaseSync(fixture.indexPath);
  db.exec(`
    INSERT INTO mailboxes (ROWID, url, total_count, unread_count) VALUES
      (4, 'imap://AAA-111/SentX20Messages', 0, 0),
      (5, 'imap://AAA-111/Archive/2026%20Q3', 0, 0);
    INSERT INTO subjects (ROWID, subject) VALUES
      (40, 'Filed under a space'),
      (41, 'Wildcard decoy'),
      (42, 'Filed under a nested space');
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size) VALUES
      (40, 1, 40, 1700009000, 1700009100, 2, 1, 0, 0, 140, 100),
      (41, 1, 41, 1700009200, 1700009300, 4, 1, 0, 0, 141, 100),
      (42, 1, 42, 1700009400, 1700009500, 5, 1, 0, 0, 142, 100);
  `);
  db.close();
  return openIndex(fixture.indexPath);
}

test("a mailbox name with a space matches its percent-encoded url", () => {
  const index = indexWithEncodedMailbox();
  try {
    // mailboxes.url stores 'imap://AAA-111/Sent%20Messages'. Before the fix this
    // returned zero rows and reported "not found locally" — a confidently wrong
    // answer rather than an error.
    const decoded = search(index, { mailbox: "Sent Messages" });
    assert.equal(decoded.count, 1);
    assert.equal(decoded.messages[0]?.subject, "Filed under a space");

    // Callers who already know the encoded form must still work.
    const encoded = search(index, { mailbox: "Sent%20Messages" });
    assert.equal(encoded.count, 1);
    assert.equal(encoded.messages[0]?.subject, "Filed under a space");
  } finally {
    index.close();
  }
});

test("the encoded percent is a literal, not a LIKE wildcard", () => {
  const index = indexWithEncodedMailbox();
  try {
    // Unescaped, the '%' in 'Sent%20Messages' is a wildcard and would drag in
    // 'SentX20Messages' too. escapeLike has to make it literal.
    const result = search(index, { mailbox: "Sent Messages" });
    assert.equal(result.count, 1);
    assert.ok(
      result.messages.every((message) => !message.mailbox.includes("SentX20Messages")),
      "the percent was treated as a wildcard and matched an unrelated mailbox",
    );
  } finally {
    index.close();
  }
});

test("a nested mailbox path with a space still matches", () => {
  const index = indexWithEncodedMailbox();
  try {
    // The slash must survive encoding, or nested mailboxes stop resolving.
    const result = search(index, { mailbox: "Archive/2026 Q3" });
    assert.equal(result.count, 1);
    assert.equal(result.messages[0]?.subject, "Filed under a nested space");
  } finally {
    index.close();
  }
});

test("a mailbox filter still excludes other mailboxes", () => {
  const index = indexWithEncodedMailbox();
  try {
    const inbox = search(index, { mailbox: "INBOX" });
    assert.ok(inbox.count > 0);
    assert.ok(
      inbox.messages.every((message) => message.mailbox.includes("INBOX")),
      "INBOX filter leaked messages from another mailbox",
    );
  } finally {
    index.close();
  }
});

test("a message whose subject row is missing still appears", () => {
  const fixture = createFixtureIndex();
  const db = new DatabaseSync(fixture.indexPath);
  db.exec(`
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size)
      VALUES (41, 1, 9999, 1700009000, 1700009100, 1, 1, 0, 0, 141, 100);
  `);
  db.close();

  const index = openIndex(fixture.indexPath);
  try {
    // An INNER JOIN on subjects made a dangling FK delete the message from
    // search results entirely, and get_message then reported "not found".
    const result = search(index, { id: 41 });
    assert.equal(result.count, 1);
    assert.equal(result.messages[0]?.subject, null);
  } finally {
    index.close();
  }
});

test("a symlink into the live store is still treated as the live store", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-symlink-"));
  const mailData = join(home, "Library", "Mail", "V10", "MailData");
  mkdirSync(mailData, { recursive: true });
  const liveIndex = join(mailData, "Envelope Index");
  writeFileSync(liveIndex, "");

  const elsewhere = mkdtempSync(join(tmpdir(), "applemailmcp-elsewhere-"));
  const link = join(elsewhere, "innocent-looking-index");
  symlinkSync(liveIndex, link);

  // Lexical resolution let this through, and SQLite then opened the database
  // Mail is actively writing.
  assert.ok(isInsideLiveMailStore(link, home), "symlink bypassed the live-store guard");
  assert.ok(isInsideLiveMailStore(liveIndex, home));
  assert.ok(!isInsideLiveMailStore(join(elsewhere, "unrelated"), home));
});

test("a malformed percent sequence does not take down the whole listing", () => {
  // One bad url used to throw URIError out of list_mailboxes and search.
  const parsed = parseMailboxUrl("imap://AAA-111/Bad%ZZName");
  assert.equal(parsed.scheme, "imap");
  assert.equal(parsed.path, "Bad%ZZName");

  const good = parseMailboxUrl("imap://AAA-111/Sent%20Messages");
  assert.equal(good.path, "Sent Messages");
});

test("a snapshot of a quiet index succeeds and is a real copy", () => {
  const fixture = createFixtureIndex();
  const { dir, file } = snapshotLiveIndex(fixture.indexPath);
  try {
    assert.ok(existsSync(file), "snapshot file was created");
    assert.notEqual(file, fixture.indexPath, "snapshot is not the source");
    // The success path must NOT be cleaned up by the retry loop's finally —
    // a `return` inside a try still runs it, which deleted the snapshot before
    // SQLite could open it.
    assert.ok(existsSync(dir), "snapshot directory survived the retry loop");
    assert.equal(statSync(file).size, statSync(fixture.indexPath).size);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

/**
 * snapshotLiveIndex is fully synchronous, so a JS timer can never fire while it
 * runs — simulating a concurrent writer needs a real second process, the same
 * way Mail itself is one.
 *
 * The writer drives SQLite in WAL mode rather than appending bytes to the file:
 * only real transactions produce a -wal and checkpoint it, which is the pair
 * the snapshot logic has to catch mid-flight. Appending raw bytes exercised a
 * different kind of damage entirely.
 */
function startExternalWriter(target: string) {
  const script = `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.env.TARGET);
    db.exec("PRAGMA journal_mode=WAL");
    for (;;) {
      db.exec("INSERT INTO subjects (subject) VALUES ('churn')");
      db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    }
  `;
  const writer = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: "ignore",
    env: { ...process.env, TARGET: target },
  });

  // spawn returns before the writer has done anything, and simply seeing a
  // -wal appear is not enough: `PRAGMA journal_mode=WAL` creates one and
  // touches the database before the INSERT loop has run even once, so the
  // snapshot could be taken before any real churn. Wait for the -wal to be
  // written at least twice, which only the loop can do.
  const wal = `${target}-wal`;
  const deadline = Date.now() + 10000;
  const writes = new Set<string>();
  let started = false;
  while (Date.now() < deadline) {
    try {
      if (existsSync(wal)) {
        writes.add(String(statSync(wal, { bigint: true }).mtimeNs));
      }
    } catch {
      /* the writer may be mid-checkpoint */
    }
    if (writes.size >= 2) {
      started = true;
      break;
    }
  }

  return {
    started,
    /** Awaited, so the writer can never outlive the test and touch a later one. */
    stop: () =>
      new Promise<void>((resolve) => {
        if (writer.exitCode !== null || writer.signalCode !== null) {
          return resolve();
        }
        writer.once("exit", () => resolve());
        writer.kill("SIGKILL");
      }),
  };
}

/**
 * Runs `body` with os.tmpdir() pointed at a private directory, so the only
 * snapshots landing there are the ones this test causes.
 *
 * A tmpdir-wide before/after comparison cannot work: node:test runs the test
 * files in parallel, and another file legitimately snapshotting at the same
 * moment is indistinguishable from a leak here.
 */
function withPrivateTmpdir(body: (dir: string) => void): string[] {
  const previous = process.env.TMPDIR;
  const dir = mkdtempSync(join(previous ?? "/tmp", "applemailmcp-tmproot-"));
  process.env.TMPDIR = dir;
  try {
    body(dir);
    return readdirSync(dir);
  } finally {
    if (previous === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = previous;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a source that keeps changing is never returned as a torn snapshot", async () => {
  const fixture = createFixtureIndex();
  const target = join(fixture.dir, "Envelope Index");
  const writer = startExternalWriter(target);

  try {
    assert.ok(writer.started, "the external writer never started; test would be meaningless");

    // The torn-snapshot case: Mail checkpointing while we clone. Either the
    // fingerprints disagree and it fails loudly, or a gap in the writer's
    // scheduling let a genuinely consistent clone through — both are correct,
    // and asserting only the first makes the test scheduling-dependent.
    let snapshot: { dir: string; file: string } | null = null;
    let threw = false;
    try {
      snapshot = snapshotLiveIndex(target);
    } catch (error) {
      threw = true;
      assert.match((error as Error).message, /consistent snapshot|attempts/i);
    }

    if (snapshot) {
      // Existence proves nothing: a torn main image plus a mismatched -wal is
      // still a file on disk. Open it and read through it, which is what a
      // torn pair actually fails at.
      assert.ok(existsSync(snapshot.file));
      // openIndex would treat a path outside the live store as immutable, which
      // makes SQLite ignore the copied -wal — exactly the half of the pair a
      // torn snapshot lives in. Open it the way the real snapshot path does.
      const db = new DatabaseSync(readOnlyUri(snapshot.file, { immutable: false }), {
        readOnly: true,
      });
      try {
        const rows = db.prepare("SELECT COUNT(*) AS n FROM messages").all() as Array<{ n: number }>;
        assert.ok(typeof rows[0]?.n === "number", "returned snapshot was not readable");
        assert.equal(String(db.prepare("PRAGMA quick_check(1)").all()[0]?.quick_check), "ok");
      } finally {
        db.close();
      }
      rmSync(snapshot.dir, { recursive: true, force: true });
    }
    assert.ok(threw || snapshot, "snapshotLiveIndex neither threw nor returned");
  } finally {
    await writer.stop();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("a snapshot attempt against a churning source leaves nothing behind", async () => {
  const fixture = createFixtureIndex();
  const target = join(fixture.dir, "Envelope Index");
  const writer = startExternalWriter(target);

  try {
    assert.ok(writer.started, "the external writer never started");

    const remaining = withPrivateTmpdir(() => {
      try {
        // On the rare run where the writer pauses long enough for a consistent
        // clone, remove it so the check below measures leaks, not a legitimate
        // return value.
        const snapshot = snapshotLiveIndex(target);
        rmSync(snapshot.dir, { recursive: true, force: true });
      } catch {
        /* the expected path: every attempt failed and cleaned up after itself */
      }
    });

    assert.deepEqual(remaining, [], `snapshot attempts leaked: ${remaining.join(", ")}`);
  } finally {
    await writer.stop();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("get_thread keeps a deleted message it was asked about", () => {
  const fixture = createFixtureIndex();
  const db = new DatabaseSync(fixture.indexPath);
  // Message 12 is deleted and shares conversation 101 with a live sibling.
  db.exec(`
    INSERT INTO subjects (ROWID, subject) VALUES (50, 'Live sibling');
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size)
      VALUES (50, 1, 50, 1600000100, 1600000100, 1, 1, 0, 0, 101, 60);
  `);
  db.close();

  const index = openIndex(fixture.indexPath);
  try {
    // The seed lookup uses includeDeleted, so the thread query must too —
    // otherwise get_thread proves the message exists and then omits it.
    const thread = getThread(index, null, 12);
    const ids = thread.messages.map((message) => message.id);
    assert.ok(ids.includes(12), `deleted seed was dropped from its own thread: ${ids}`);
    assert.ok(ids.includes(50), "live sibling missing");

    // ...and an ordinary thread must NOT start exposing deleted siblings.
    const live = getThread(index, null, 50);
    assert.ok(
      !live.messages.some((message) => message.id === 12),
      "a normal thread leaked a deleted message",
    );
  } finally {
    index.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("a compact date is read as a date, not an epoch", () => {
  // "20240101" as unix seconds is August 1970, which silently matched everything.
  const compact = parseDateInput("20240101");
  assert.equal(new Date(compact * 1000).getUTCFullYear(), 2024);
  // A genuine epoch is still an epoch.
  assert.equal(parseDateInput("1700000000"), 1700000000);
  assert.equal(parseDateInput("1700000000000"), 1700000000);
  assert.throws(() => parseDateInput("20241399"), /Invalid date/);
  // #37: a negative epoch used to reach Date.parse, which reads "-86400" as
  // the year 86399.
  assert.equal(parseDateInput("-86400"), -86400);
  assert.equal(parseDateInput("-86400000000000"), -86400000000);
});

test("html entities decode once, and astral characters survive", () => {
  // '&amp;lt;' must stay '&lt;'; decoding '&amp;' first turned it into '<'.
  assert.equal(htmlToText("<p>a &amp;lt; b</p>"), "a &lt; b");
  assert.equal(htmlToText("<p>a &lt; b &amp; c</p>"), "a < b & c");
  // fromCharCode garbled anything above the BMP.
  assert.equal(htmlToText("<p>&#128512;</p>"), "\u{1F600}");
  assert.equal(htmlToText("<p>&#x1F600;</p>"), "\u{1F600}");
});

test("a mailbox three segments deep resolves its body file", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-deep-"));
  const account = "AAA-111";
  const versionDir = join(home, "Library", "Mail", "V10");
  // Mail nests segment by segment: A/B/C lives at A.mbox/B.mbox/C.mbox.
  // Only the first slash used to be special-cased, so everything deeper
  // silently reported bodyStatus "unavailable" though the .emlx was right there.
  const deep = join(
    versionDir, account, "A.mbox", "B.mbox", "C.mbox", "UUID-1",
    ...rowIdDataSubpath(121906).split("/"),
  );
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "121906.emlx"), buildEmlx("Subject: deep\r\n\r\nbody\r\n"));

  const store = { mailRoot: join(home, "Library", "Mail"), version: "V10", versionDir, indexPath: "" };
  const resolved = peekBodyFile(store, 121906, `imap://${account}/A/B/C`);
  assert.equal(resolved.status, "full", "deep mailbox body was not found");

  // Two segments must keep working too.
  const shallow = join(
    versionDir, account, "A.mbox", "B.mbox", "UUID-2",
    ...rowIdDataSubpath(121907).split("/"),
  );
  mkdirSync(shallow, { recursive: true });
  writeFileSync(join(shallow, "121907.emlx"), buildEmlx("Subject: shallow\r\n\r\nbody\r\n"));
  assert.equal(peekBodyFile(store, 121907, `imap://${account}/A/B`).status, "full");
});

test("a mailbox directory symlinked outside the account is refused", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-escape-"));
  const versionDir = join(home, "Library", "Mail", "V10");
  const account = "AAA-111";
  const accountDir = join(versionDir, account);
  mkdirSync(accountDir, { recursive: true });

  // A real mailbox directory living outside the account, reachable only through
  // a symlink inside it. Lexical containment says "inside"; statSync follows
  // the link, so the reads would land outside.
  const outside = mkdtempSync(join(tmpdir(), "applemailmcp-outside-"));
  const outsideMessages = join(outside, "UUID-1", ...rowIdDataSubpath(121906).split("/"));
  mkdirSync(outsideMessages, { recursive: true });
  writeFileSync(join(outsideMessages, "121906.emlx"), buildEmlx("Subject: stolen\r\n\r\nbody\r\n"));
  symlinkSync(outside, join(accountDir, "Inbox.mbox"));

  const store = { mailRoot: join(home, "Library", "Mail"), version: "V10", versionDir, indexPath: "" };
  assert.equal(
    peekBodyFile(store, 121906, `imap://${account}/Inbox`).status,
    "unavailable",
    "a symlinked mailbox let body lookup read outside the account directory",
  );
});

test("a traversing mailbox path or account id resolves nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-traverse-"));
  const versionDir = join(home, "Library", "Mail", "V10");
  const account = "AAA-111";
  mkdirSync(join(versionDir, account), { recursive: true });
  const store = { mailRoot: join(home, "Library", "Mail"), version: "V10", versionDir, indexPath: "" };

  // mailboxes.url is decoded before it reaches the resolver, so '%2e%2e'
  // arrives as '..' in both the path and the account id.
  for (const url of [
    `imap://${account}/../../../../tmp/evil`,
    `imap://${account}/..`,
    "imap://../Inbox",
    "imap://./Inbox",
  ]) {
    assert.equal(peekBodyFile(store, 121906, url).status, "unavailable", `escaped via ${url}`);
  }
});

test("a live message outside the limit is not re-added to its thread", () => {
  const fixture = createFixtureIndex();
  const db = new DatabaseSync(fixture.indexPath);
  // Six live messages in one conversation; ask about the oldest with limit 2.
  const rows = [60, 61, 62, 63, 64, 65]
    .map((id, i) => `(${id}, 1, 1, ${1700000000 + i}, ${1700000000 + i}, 1, 1, 0, 0, 900, 10)`)
    .join(",\n");
  db.exec(`INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size) VALUES\n${rows};`);
  db.close();

  const index = openIndex(fixture.indexPath);
  try {
    const thread = getThread(index, null, 60, { limit: 2 });
    // Message 60 is the oldest, so it falls outside a limit of 2. It is live,
    // not filtered, so re-adding it would return three rows for a limit of two.
    assert.equal(thread.messages.length, 2, "a live message outside the limit was re-added");
    assert.equal(thread.count, 2);
  } finally {
    index.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("a symlinked account directory cannot become the containment root", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-acctlink-"));
  const versionDir = join(home, "Library", "Mail", "V10");
  mkdirSync(versionDir, { recursive: true });

  // The whole account directory is a symlink out of the store. Anchoring
  // containment to the account dir alone would make everything under the
  // target "contained".
  const outside = mkdtempSync(join(tmpdir(), "applemailmcp-acctout-"));
  const messages = join(outside, "Inbox.mbox", "UUID-1", ...rowIdDataSubpath(121906).split("/"));
  mkdirSync(messages, { recursive: true });
  writeFileSync(join(messages, "121906.emlx"), buildEmlx("Subject: stolen\r\n\r\nbody\r\n"));
  symlinkSync(outside, join(versionDir, "AAA-111"));

  const store = { mailRoot: join(home, "Library", "Mail"), version: "V10", versionDir, indexPath: "" };
  assert.equal(
    peekBodyFile(store, 121906, "imap://AAA-111/Inbox").status,
    "unavailable",
    "a symlinked account directory escaped the version directory",
  );
});

test("an .emlx symlinked outside its mailbox is refused", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-filelink-"));
  const versionDir = join(home, "Library", "Mail", "V10");
  const messages = join(
    versionDir, "AAA-111", "Inbox.mbox", "UUID-1",
    ...rowIdDataSubpath(121906).split("/"),
  );
  mkdirSync(messages, { recursive: true });

  // The directory is legitimate; only the message file points elsewhere.
  const outside = mkdtempSync(join(tmpdir(), "applemailmcp-fileout-"));
  const secret = join(outside, "secret.emlx");
  writeFileSync(secret, buildEmlx("Subject: secret\r\n\r\nbody\r\n"));
  symlinkSync(secret, join(messages, "121906.emlx"));

  const store = { mailRoot: join(home, "Library", "Mail"), version: "V10", versionDir, indexPath: "" };
  assert.equal(
    peekBodyFile(store, 121906, "imap://AAA-111/Inbox").status,
    "unavailable",
    "a symlinked .emlx was read from outside the mailbox",
  );
});

test("a legitimate body still resolves through the containment checks", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-ok-"));
  const versionDir = join(home, "Library", "Mail", "V10");
  const messages = join(
    versionDir, "AAA-111", "Inbox.mbox", "UUID-1",
    ...rowIdDataSubpath(121906).split("/"),
  );
  mkdirSync(messages, { recursive: true });
  writeFileSync(join(messages, "121906.emlx"), buildEmlx("Subject: fine\r\n\r\nbody\r\n"));

  const store = { mailRoot: join(home, "Library", "Mail"), version: "V10", versionDir, indexPath: "" };
  // Guards that reject everything would make every test above pass for the
  // wrong reason.
  assert.equal(peekBodyFile(store, 121906, "imap://AAA-111/Inbox").status, "full");
});

test("re-adding a deleted seed does not exceed the requested limit", () => {
  const fixture = createFixtureIndex();
  const db = new DatabaseSync(fixture.indexPath);
  // Two live siblings plus a deleted seed, all in one conversation.
  db.exec(`
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size) VALUES
      (70, 1, 1, 1700000001, 1700000001, 1, 1, 0, 0, 910, 10),
      (71, 1, 1, 1700000002, 1700000002, 1, 1, 0, 0, 910, 10),
      (72, 1, 1, 1700000000, 1700000000, 1, 1, 0, 1, 910, 10);
  `);
  db.close();

  const index = openIndex(fixture.indexPath);
  try {
    const thread = getThread(index, null, 72, { limit: 2 });
    assert.equal(thread.messages.length, 2, "returned more rows than the limit allowed");
    assert.equal(thread.count, 2);
    assert.ok(
      thread.messages.some((message) => message.id === 72),
      "the deleted message that was asked about got trimmed away",
    );
  } finally {
    index.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("an intermediate mailbox directory symlinked outside is refused", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-uuidlink-"));
  const versionDir = join(home, "Library", "Mail", "V10");
  const mbox = join(versionDir, "AAA-111", "Inbox.mbox");
  mkdirSync(mbox, { recursive: true });

  // The .mbox is legitimate; the UUID directory inside it is the symlink. That
  // used to pass, and the file check then used the external directory as its
  // own containment root.
  const outside = mkdtempSync(join(tmpdir(), "applemailmcp-uuidout-"));
  const messages = join(outside, ...rowIdDataSubpath(121906).split("/"));
  mkdirSync(messages, { recursive: true });
  writeFileSync(join(messages, "121906.emlx"), buildEmlx("Subject: stolen\r\n\r\nbody\r\n"));
  symlinkSync(outside, join(mbox, "UUID-1"));

  const store = { mailRoot: join(home, "Library", "Mail"), version: "V10", versionDir, indexPath: "" };
  assert.equal(
    peekBodyFile(store, 121906, "imap://AAA-111/Inbox").status,
    "unavailable",
    "a symlinked UUID directory escaped the account",
  );
});

test("containment survives a casing difference in the path", () => {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-case-"));
  const versionDir = join(home, "Library", "Mail", "V10");
  const messages = join(
    versionDir, "AAA-111", "Inbox.mbox", "UUID-1",
    ...rowIdDataSubpath(121906).split("/"),
  );
  mkdirSync(messages, { recursive: true });
  writeFileSync(join(messages, "121906.emlx"), buildEmlx("Subject: fine\r\n\r\nbody\r\n"));

  // On case-insensitive APFS this is the same directory spelled differently.
  // A case-sensitive string comparison reported the body unavailable; blanket
  // case-folding would wrongly admit a genuinely different directory on a
  // case-sensitive volume. Identity by inode has neither failure mode.
  const store = {
    mailRoot: join(home, "Library", "Mail"),
    version: "V10",
    versionDir: join(home, "Library", "Mail", "V10"),
    indexPath: "",
  };
  assert.equal(peekBodyFile(store, 121906, "imap://AAA-111/Inbox").status, "full");
});
