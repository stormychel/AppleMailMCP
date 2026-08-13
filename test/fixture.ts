//
//  fixture.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Fixture = {
  dir: string;
  indexPath: string;
};

export function createFixtureIndex(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "applemailmcp-fixture-"));
  const indexPath = join(dir, "Envelope Index");
  const db = new DatabaseSync(indexPath);
  db.exec(`
    CREATE TABLE subjects (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT COLLATE RTRIM NOT NULL
    );
    CREATE TABLE addresses (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      address TEXT COLLATE NOCASE NOT NULL,
      comment TEXT COLLATE BINARY NOT NULL
    );
    CREATE TABLE mailboxes (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT COLLATE BINARY NOT NULL,
      total_count INTEGER NOT NULL DEFAULT 0,
      unread_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      sender INTEGER,
      subject INTEGER NOT NULL,
      date_sent INTEGER,
      date_received INTEGER,
      mailbox INTEGER NOT NULL,
      read INTEGER NOT NULL DEFAULT 0,
      flagged INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      conversation_id INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE recipients (
      ROWID INTEGER PRIMARY KEY,
      message INTEGER NOT NULL,
      address INTEGER NOT NULL,
      type INTEGER,
      position INTEGER
    );
    CREATE TABLE attachments (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      message INTEGER NOT NULL,
      attachment_id TEXT,
      name TEXT
    );
  `);

  db.exec(`
    INSERT INTO subjects (ROWID, subject) VALUES
      (1, 'Critical Alerts entitlement'),
      (2, 'Lunch tomorrow'),
      (3, 'Deleted noise');
    INSERT INTO addresses (ROWID, address, comment) VALUES
      (1, 'developer@apple.com', 'Apple Developer'),
      (2, 'michel@example.com', 'Michel'),
      (3, 'friend@example.com', 'Friend');
    INSERT INTO mailboxes (ROWID, url, total_count, unread_count) VALUES
      (1, 'imap://AAA-111/INBOX', 2, 1),
      (2, 'imap://AAA-111/Sent%20Messages', 0, 0),
      (3, 'local://BBB-222/Outbox', 0, 0);
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size) VALUES
      (10, 1, 1, 1700000000, 1700000100, 1, 0, 1, 0, 99, 1234),
      (11, 3, 2, 1700001000, 1700001100, 1, 1, 0, 0, 100, 200),
      (12, 1, 3, 1600000000, 1600000000, 1, 1, 0, 1, 101, 50);
    INSERT INTO recipients (ROWID, message, address, type, position) VALUES
      (1, 10, 2, 0, 0),
      (2, 11, 2, 0, 0),
      (3, 12, 2, 0, 0);
    INSERT INTO attachments (ROWID, message, attachment_id, name) VALUES
      (1, 10, 'a1', 'form.pdf');
  `);
  db.close();
  return { dir, indexPath };
}
