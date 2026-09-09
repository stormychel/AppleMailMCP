//
//  messages-fixture.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 09/09/2026.
//

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APPLE_EPOCH_OFFSET } from "../src/calendar/format.ts";

export type MessagesFixture = {
  dir: string;
  dbPath: string;
};

/** ISO-8601 (UTC) to the nanoseconds-since-2001 that a modern store writes. */
export function appleNanos(iso: string): number {
  return (Math.floor(Date.parse(iso) / 1000) - APPLE_EPOCH_OFFSET) * 1e9;
}

/** The same instant on the pre-10.13 seconds scale. */
export function appleSecs(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000) - APPLE_EPOCH_OFFSET;
}

/**
 * A nanosecond date carrying a sub-millisecond part, as a BigInt.
 *
 * It has to be a BigInt: the value exceeds 2^53, so adding nanoseconds to it in
 * JS floating point would quietly round the very digits the test is about.
 * 41,558 of 42,392 messages on the development store carry a sub-millisecond
 * remainder, so this is the normal case, not a contrived one.
 */
export function appleNanosPrecise(iso: string, nanos: number): bigint {
  return BigInt(appleSecs(iso)) * 1_000_000_000n + BigInt(nanos);
}

/**
 * Builds a real typedstream blob rather than a stand-in. The byte layout is
 * copied from a blob read out of a live chat.db (ROWID 145885 on the store
 * checked on 2026-09-09), so the decoder is exercised against the framing it
 * actually has to survive — a fixture holding plain UTF-8 would pass while the
 * decoder was completely wrong.
 */
export function typedstream(text: string): Uint8Array {
  const body = Buffer.from(text, "utf8");
  const parts: Buffer[] = [
    Buffer.from("\x04\x0bstreamtyped", "binary"),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x12]),
    Buffer.from("NSAttributedString\x00", "latin1"),
    Buffer.from([0x84, 0x84, 0x08]),
    Buffer.from("NSObject\x00", "latin1"),
    Buffer.from([0x85, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from("NSString\x01", "latin1"),
    Buffer.from([0x94, 0x84, 0x01, 0x2b]),
    encodeLength(body.length),
    body,
    // Trailing object graph: the attribute dictionary a real blob carries. Its
    // NSString keys are what must never be mistaken for the message text.
    Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x84, 0x84, 0x0c]),
    Buffer.from("NSDictionary\x00", "latin1"),
    Buffer.from([0x84, 0x01, 0x69, 0x01, 0x92, 0x84, 0x84, 0x84, 0x08]),
    Buffer.from("NSString\x01", "latin1"),
    Buffer.from([0x94, 0x84, 0x01, 0x2b, 0x22]),
    Buffer.from("__kIMMessagePartAttributeName", "latin1"),
    Buffer.from([0x86]),
  ];
  return new Uint8Array(Buffer.concat(parts));
}

function encodeLength(length: number): Buffer {
  if (length <= 0x7f) {
    return Buffer.from([length]);
  }
  const buf = Buffer.alloc(3);
  buf[0] = 0x81;
  buf.writeUInt16LE(length, 1);
  return buf;
}

export const MESSAGE_IDS = {
  /** Body only in attributedBody — the 96% case on a real store. */
  blobOnly: 1,
  /** Body in both columns, so `text` wins and the decoder is not consulted. */
  plainText: 2,
  /** Attachment-only: the body decodes to U+FFFC and nothing else. */
  attachmentOnly: 3,
  /** A classic tapback, excluded from a plain search. */
  tapback: 4,
  /** A group rename, excluded from a plain search. */
  rename: 5,
  /** Pre-10.13 row still on the seconds scale. */
  ancient: 6,
  /** Long enough to need the 0x81 uint16 length. */
  long: 7,
  /** An emoji tapback (macOS 14+). */
  emojiTapback: 8,
  /** Edited after sending. */
  edited: 9,
  /** Three messages sharing one second, in a chat of their own. */
  sameSecondA: 10,
  sameSecondB: 11,
  sameSecondC: 12,
  /** Two messages inside one millisecond, differing only below it. */
  subMsNewer: 13,
  subMsOlder: 14,
  /**
   * No date at all — the column is nullable even though a real store fills it.
   * There are two on purpose: with only one it is always the last row of the
   * chat, so its cursor is never needed and a test cannot tell whether dateless
   * rows are reachable.
   */
  dateless: 15,
  datelessOlder: 16,
  /**
   * One nanosecond apart. The raw column separates them; the seconds-scaled
   * double cannot, because its granularity at these timestamps is about 128ns.
   * A cursor built on the scaled value therefore loses one of them.
   */
  nanoNewer: 17,
  nanoOlder: 18,
} as const;

export const CHAT_IDS = {
  direct: 1,
  group: 2,
  sameSecond: 3,
  subMillisecond: 4,
  nanosecond: 5,
} as const;

/** Both inside millisecond 5 of this second, separated only by nanoseconds. */
export const SUB_MS_SECOND = "2026-09-04T18:00:00Z";
export const SUB_MS_NEWER_NANOS = 5_654_321;
export const SUB_MS_OLDER_NANOS = 5_123_456;

export const NANO_SECOND = "2026-09-04T19:00:00Z";
export const NANO_NEWER = 7_000_002;
export const NANO_OLDER = 7_000_001;

/**
 * Milliseconds apart, so they floor to one second. A cursor that carries only
 * whole seconds either returns the boundary row again or skips its neighbours,
 * and both look like a working pager until a chat does this.
 */
export const SAME_SECOND = "2026-09-04T12:00:00Z";

export const LONG_BODY = `Recovered from the blob. ${"pad ".repeat(80)}needle-in-a-long-body`;

/**
 * Column names and join keys mirror a real chat.db (macOS 26.6). Only the
 * columns this server reads are declared; the real table has 90-odd, and
 * pretending otherwise would hide a missing-column bug rather than surface it.
 */
export function createMessagesFixture(dir?: string): MessagesFixture {
  const root = dir ?? mkdtempSync(join(tmpdir(), "applemsg-fixture-"));
  const dbPath = join(root, "chat.db");
  const db = new DatabaseSync(dbPath);

  db.exec(`
    CREATE TABLE handle (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT,
      service TEXT,
      uncanonicalized_id TEXT
    );
    CREATE TABLE chat (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT,
      style INTEGER,
      chat_identifier TEXT,
      service_name TEXT,
      room_name TEXT,
      display_name TEXT,
      account_login TEXT,
      group_id TEXT
    );
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT,
      text TEXT,
      attributedBody BLOB,
      handle_id INTEGER,
      service TEXT,
      date INTEGER,
      date_read INTEGER,
      date_edited INTEGER,
      date_retracted INTEGER,
      is_from_me INTEGER,
      is_read INTEGER,
      item_type INTEGER,
      group_action_type INTEGER,
      group_title TEXT,
      associated_message_guid TEXT,
      associated_message_type INTEGER,
      balloon_bundle_id TEXT,
      expressive_send_style_id TEXT,
      destination_caller_id TEXT,
      cache_has_attachments INTEGER
    );
    CREATE TABLE attachment (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      guid TEXT,
      filename TEXT,
      mime_type TEXT,
      transfer_name TEXT,
      total_bytes INTEGER,
      is_sticker INTEGER
    );
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
  `);

  const handle = db.prepare(
    `INSERT INTO handle (ROWID, id, service, uncanonicalized_id) VALUES (?, ?, ?, ?)`,
  );
  handle.run(1, "+32486902758", "iMessage", null);
  handle.run(2, "someone@example.com", "iMessage", "someone@example.com");

  const chat = db.prepare(
    `INSERT INTO chat (ROWID, guid, style, chat_identifier, service_name, display_name)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  chat.run(CHAT_IDS.direct, "any;-;+32486902758", 45, "+32486902758", "iMessage", "");
  chat.run(CHAT_IDS.group, "any;+;chat999", 43, "chat999", "iMessage", "Team Chat");
  chat.run(CHAT_IDS.sameSecond, "any;-;+32400000000", 45, "+32400000000", "iMessage", "");
  chat.run(CHAT_IDS.subMillisecond, "any;-;+32400000001", 45, "+32400000001", "iMessage", "");
  chat.run(CHAT_IDS.nanosecond, "any;-;+32400000002", 45, "+32400000002", "iMessage", "");

  const message = db.prepare(
    `INSERT INTO message (
       ROWID, guid, text, attributedBody, handle_id, service, date, date_edited,
       date_retracted, is_from_me, item_type, group_action_type, group_title,
       associated_message_guid, associated_message_type, cache_has_attachments
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // text NULL, body only in the blob.
  message.run(
    MESSAGE_IDS.blobOnly, "GUID-BLOB", null, typedstream("The MacBook arrives Tuesday"),
    1, "iMessage", appleNanos("2026-09-01T10:00:00Z"), 0, 0, 0, 0, 0, null, null, 0, 0,
  );
  // Both present: `text` wins.
  message.run(
    MESSAGE_IDS.plainText, "GUID-PLAIN", "Plain column wins", typedstream("blob loses"),
    1, "iMessage", appleNanos("2026-09-02T10:00:00Z"), 0, 0, 1, 0, 0, null, null, 0, 0,
  );
  // Attachment only.
  message.run(
    MESSAGE_IDS.attachmentOnly, "GUID-ATTACH", null, typedstream("￼"),
    1, "iMessage", appleNanos("2026-09-03T10:00:00Z"), 0, 0, 0, 0, 0, null, null, 0, 1,
  );
  // Classic tapback on the blob-only message.
  message.run(
    MESSAGE_IDS.tapback, "GUID-TAPBACK", null, typedstream("Laughed at “The MacBook arrives Tuesday”"),
    1, "iMessage", appleNanos("2026-09-04T10:00:00Z"), 0, 0, 0, 0, 0, null,
    "p:0/GUID-BLOB", 2003, 0,
  );
  // Group rename.
  message.run(
    MESSAGE_IDS.rename, "GUID-RENAME", null, null,
    1, "iMessage", appleNanos("2026-09-05T10:00:00Z"), 0, 0, 0, 2, 0, "Team Chat",
    null, 0, 0,
  );
  // Pre-10.13 seconds scale.
  message.run(
    MESSAGE_IDS.ancient, "GUID-ANCIENT", "Sent on the old scale", null,
    1, "SMS", appleSecs("2012-06-01T08:00:00Z"), 0, 0, 0, 0, 0, null, null, 0, 0,
  );
  // Long body: forces the 0x81 uint16 length.
  message.run(
    MESSAGE_IDS.long, "GUID-LONG", null, typedstream(LONG_BODY),
    2, "iMessage", appleNanos("2026-09-06T10:00:00Z"), 0, 0, 0, 0, 0, null, null, 0, 0,
  );
  // Emoji tapback.
  message.run(
    MESSAGE_IDS.emojiTapback, "GUID-EMOJI", null, typedstream("🎉"),
    2, "iMessage", appleNanos("2026-09-07T10:00:00Z"), 0, 0, 0, 0, 0, null,
    "bp:GUID-LONG", 2006, 0,
  );
  // Edited after sending.
  message.run(
    MESSAGE_IDS.edited, "GUID-EDITED", null, typedstream("Fixed the typo"),
    1, "iMessage", appleNanos("2026-09-08T10:00:00Z"),
    appleNanos("2026-09-08T10:05:00Z"), 0, 1, 0, 0, null, null, 0, 0,
  );

  // Same wall-clock second, distinguished only by ROWID.
  const sameSecond = appleNanos(SAME_SECOND);
  for (const id of [MESSAGE_IDS.sameSecondA, MESSAGE_IDS.sameSecondB, MESSAGE_IDS.sameSecondC]) {
    message.run(
      id, `GUID-SS-${id}`, null, typedstream(`tick ${id}`),
      1, "iMessage", sameSecond, 0, 0, 0, 0, 0, null, null, 0, 0,
    );
  }

  // Two rows one millisecond apart is not enough — these differ only *below* a
  // millisecond, which is what a cursor serialised through an ISO timestamp
  // cannot express. Bound as BigInt so the nanoseconds survive the insert.
  const precise = db.prepare(
    `INSERT INTO message (
       ROWID, guid, text, attributedBody, handle_id, service, date, date_edited,
       date_retracted, is_from_me, item_type, group_action_type, group_title,
       associated_message_guid, associated_message_type, cache_has_attachments
     ) VALUES (?, ?, NULL, ?, 1, 'iMessage', ?, 0, 0, 0, 0, 0, NULL, NULL, 0, 0)`,
  );
  precise.run(
    MESSAGE_IDS.subMsNewer, "GUID-SUBMS-NEW", typedstream("newer inside the millisecond"),
    appleNanosPrecise(SUB_MS_SECOND, SUB_MS_NEWER_NANOS),
  );
  precise.run(
    MESSAGE_IDS.subMsOlder, "GUID-SUBMS-OLD", typedstream("older inside the millisecond"),
    appleNanosPrecise(SUB_MS_SECOND, SUB_MS_OLDER_NANOS),
  );

  // date IS NULL. Absent from the development store, but the column permits it,
  // and a range must exclude it rather than treat it as the year 2001.
  db.prepare(
    `INSERT INTO message (
       ROWID, guid, text, attributedBody, handle_id, service, date, date_edited,
       date_retracted, is_from_me, item_type, group_action_type, group_title,
       associated_message_guid, associated_message_type, cache_has_attachments
     ) VALUES (?, 'GUID-DATELESS', 'No date at all', NULL, 1, 'iMessage', NULL, 0, 0, 0, 0, 0, NULL, NULL, 0, 0)`,
  ).run(MESSAGE_IDS.dateless);
  db.prepare(
    `INSERT INTO message (
       ROWID, guid, text, attributedBody, handle_id, service, date, date_edited,
       date_retracted, is_from_me, item_type, group_action_type, group_title,
       associated_message_guid, associated_message_type, cache_has_attachments
     ) VALUES (?, 'GUID-DATELESS-2', 'No date either', NULL, 1, 'iMessage', NULL, 0, 0, 0, 0, 0, NULL, NULL, 0, 0)`,
  ).run(MESSAGE_IDS.datelessOlder);

  precise.run(
    MESSAGE_IDS.nanoNewer, "GUID-NANO-NEW", typedstream("newer by one nanosecond"),
    appleNanosPrecise(NANO_SECOND, NANO_NEWER),
  );
  precise.run(
    MESSAGE_IDS.nanoOlder, "GUID-NANO-OLD", typedstream("older by one nanosecond"),
    appleNanosPrecise(NANO_SECOND, NANO_OLDER),
  );

  const cmj = db.prepare(
    `INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)`,
  );
  for (const id of [
    MESSAGE_IDS.blobOnly,
    MESSAGE_IDS.plainText,
    MESSAGE_IDS.attachmentOnly,
    MESSAGE_IDS.tapback,
    MESSAGE_IDS.ancient,
    MESSAGE_IDS.edited,
  ]) {
    cmj.run(CHAT_IDS.direct, id, 0);
  }
  for (const id of [MESSAGE_IDS.rename, MESSAGE_IDS.long, MESSAGE_IDS.emojiTapback]) {
    cmj.run(CHAT_IDS.group, id, 0);
  }
  for (const id of [MESSAGE_IDS.sameSecondA, MESSAGE_IDS.sameSecondB, MESSAGE_IDS.sameSecondC]) {
    cmj.run(CHAT_IDS.sameSecond, id, 0);
  }
  for (const id of [
    MESSAGE_IDS.subMsNewer,
    MESSAGE_IDS.subMsOlder,
    MESSAGE_IDS.dateless,
    MESSAGE_IDS.datelessOlder,
  ]) {
    cmj.run(CHAT_IDS.subMillisecond, id, 0);
  }
  for (const id of [MESSAGE_IDS.nanoNewer, MESSAGE_IDS.nanoOlder]) {
    cmj.run(CHAT_IDS.nanosecond, id, 0);
  }

  const chj = db.prepare(`INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)`);
  chj.run(CHAT_IDS.direct, 1);
  chj.run(CHAT_IDS.group, 1);
  chj.run(CHAT_IDS.group, 2);
  chj.run(CHAT_IDS.sameSecond, 1);
  chj.run(CHAT_IDS.subMillisecond, 1);
  chj.run(CHAT_IDS.nanosecond, 1);

  db.prepare(
    `INSERT INTO attachment (ROWID, guid, filename, mime_type, transfer_name, total_bytes, is_sticker)
     VALUES (1, 'ATT-1', '~/Library/Messages/Attachments/aa/00/ATT-1/photo.png', 'image/png', 'photo.png', 4242, 0)`,
  ).run();
  db.prepare(
    `INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, 1)`,
  ).run(MESSAGE_IDS.attachmentOnly);

  db.close();
  return { dir: root, dbPath };
}
