//
//  fixture.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildEmlx } from "../src/emlx.ts";
import type { MailStore } from "../src/types.ts";

export type Fixture = {
  dir: string;
  indexPath: string;
};

export type StoreFixture = Fixture & {
  home: string;
  store: MailStore;
};

const STORE_UUID = "50DE23C4-E58C-4987-A7AC-E5D563B68285";

export function createFixtureIndex(dir?: string): Fixture {
  const root = dir ?? mkdtempSync(join(tmpdir(), "applemailmcp-fixture-"));
  const indexPath = join(root, "Envelope Index");
  const db = new DatabaseSync(indexPath);
  db.exec(`
    CREATE TABLE properties (key TEXT PRIMARY KEY, value TEXT);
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
      size INTEGER NOT NULL DEFAULT 0,
      global_message_id INTEGER
    );
    CREATE TABLE message_global_data (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER,
      message_id_header TEXT COLLATE BINARY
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
    INSERT INTO properties (key, value) VALUES ('version', '4');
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
      (3, 'local://BBB-222/Outbox', 0, 0),
      -- A second account with a mailbox of its own, so a cross-account move
      -- (#66) has somewhere to go that is not On My Mac.
      -- ROWID 6: review.test.ts adds its own 4 and 5.
      (6, 'imap://CCC-333/Archive', 0, 0);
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
    -- Stored with angle brackets, as Mail writes it; message 11 has none.
    INSERT INTO message_global_data (ROWID, message_id, message_id_header) VALUES
      (500, 1, '<alerts-10@apple.com>');
    UPDATE messages SET global_message_id = 500 WHERE ROWID = 10;
  `);
  db.close();
  return { dir: root, indexPath };
}

export function createFixtureStore(): StoreFixture {
  const home = mkdtempSync(join(tmpdir(), "applemailmcp-home-"));
  const versionDir = join(home, "Library", "Mail", "V10");
  const mailData = join(versionDir, "MailData");
  mkdirSync(mailData, { recursive: true });
  const { indexPath } = createFixtureIndex(mailData);
  const db = new DatabaseSync(indexPath);
  db.exec(`
    INSERT INTO subjects (ROWID, subject) VALUES
      (4, 'Re: Critical Alerts entitlement'),
      (5, 'Multipart invoice'),
      (6, 'Cafe menu'),
      (7, 'Japanese hello'),
      (8, 'Ghost message');
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size) VALUES
      (13, 2, 4, 1700000200, 1700000300, 1, 1, 0, 0, 99, 400),
      (14, 1, 5, 1700002000, 1700002100, 1, 1, 0, 0, 102, 8000),
      (15, 3, 6, 1700003000, 1700003100, 1, 1, 0, 0, 103, 100),
      (16, 3, 7, 1700004000, 1700004100, 1, 1, 0, 0, 104, 100),
      (17, 3, 8, 1700005000, 1700005100, 1, 1, 0, 0, 105, 10);
    INSERT INTO recipients (ROWID, message, address, type, position) VALUES
      (4, 13, 1, 0, 0),
      (5, 14, 2, 0, 0),
      (6, 15, 2, 0, 0),
      (7, 16, 2, 0, 0),
      (8, 17, 2, 0, 0);
  `);
  db.close();

  const inbox = join(versionDir, "AAA-111", "INBOX.mbox", STORE_UUID, "Data", "Messages");
  mkdirSync(inbox, { recursive: true });

  writeFileSync(join(inbox, "10.emlx"), buildEmlx(plainMail(
    "developer@apple.com",
    "michel@example.com",
    "Critical Alerts entitlement",
    "Apple granted the Critical Alerts entitlement.\n",
  )));
  writeFileSync(join(inbox, "11.partial.emlx"), buildEmlx(htmlOnlyMail(
    "friend@example.com",
    "michel@example.com",
    "Lunch tomorrow",
    "<p>See you at <b>noon</b>.</p>",
  )));
  writeFileSync(join(inbox, "13.emlx"), buildEmlx(plainMail(
    "michel@example.com",
    "developer@apple.com",
    "Re: Critical Alerts entitlement",
    "Thanks, confirmed on our side.\n",
  )));
  writeFileSync(join(inbox, "14.emlx"), buildEmlx(multipartMail()));
  writeFileSync(join(inbox, "15.emlx"), buildEmlx(quotedPrintableMail()));
  writeFileSync(join(inbox, "16.emlx"), buildEmlx(base64Mail()));

  return {
    dir: home,
    home,
    indexPath,
    store: {
      mailRoot: join(home, "Library", "Mail"),
      version: "V10",
      versionDir,
      indexPath,
    },
  };
}

function headers(from: string, to: string, subject: string, extra: string[] = []): string {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    ...extra,
    "",
    "",
  ].join("\r\n");
}

function plainMail(from: string, to: string, subject: string, body: string): string {
  return headers(from, to, subject, ["Content-Type: text/plain; charset=utf-8"]) + body;
}

function htmlOnlyMail(from: string, to: string, subject: string, html: string): string {
  return headers(from, to, subject, ["Content-Type: text/html; charset=utf-8"]) + html;
}

function multipartMail(): string {
  return [
    headers("developer@apple.com", "michel@example.com", "Multipart invoice", [
      'Content-Type: multipart/mixed; boundary="BOUND"',
    ]),
    "--BOUND",
    "Content-Type: multipart/alternative; boundary=ALT",
    "",
    "--ALT",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Invoice attached.",
    "--ALT",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>Invoice attached.</p>",
    "--ALT--",
    "--BOUND",
    "Content-Type: application/pdf; name=form.pdf",
    "Content-Disposition: attachment; filename=form.pdf",
    "Content-Transfer-Encoding: base64",
    "",
    "JVBERi0xLjAK",
    "--BOUND--",
    "",
  ].join("\r\n");
}

function quotedPrintableMail(): string {
  return headers("friend@example.com", "michel@example.com", "Cafe menu", [
    "Content-Type: text/plain; charset=iso-8859-1",
    "Content-Transfer-Encoding: quoted-printable",
  ]) + "caf=E9 au lait\r\n";
}

function base64Mail(): string {
  const hello = Buffer.from("こんにちは", "utf8").toString("base64");
  return headers("friend@example.com", "michel@example.com", "Japanese hello", [
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ]) + `${hello}\r\n`;
}
