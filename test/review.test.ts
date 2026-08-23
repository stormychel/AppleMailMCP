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

/** A fixture with one message parked in the percent-encoded mailbox. */
function indexWithEncodedMailbox() {
  const fixture = createFixtureIndex();
  const db = new DatabaseSync(fixture.indexPath);
  db.exec(`
    INSERT INTO subjects (ROWID, subject) VALUES (40, 'Filed under a space');
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size)
      VALUES (40, 1, 40, 1700009000, 1700009100, 2, 1, 0, 0, 140, 100);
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
