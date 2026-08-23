//
//  review.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 23/08/2026.
//
//  Regressions for the findings on PR #32.
//

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openIndex } from "../src/db.ts";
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
