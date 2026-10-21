//
//  notes-fixture.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 15/10/2026.
//

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { APPLE_EPOCH_OFFSET } from "../src/calendar/format.ts";

export type NotesFixture = { dir: string; dbPath: string };

/** ISO-8601 (UTC) to Core Data reference-date seconds. */
export function apple(iso: string): number {
  return Date.parse(iso) / 1000 - APPLE_EPOCH_OFFSET;
}

// MARK: - Protobuf writer

/**
 * Real gzipped protobuf, in the layout read off a live store (see
 * src/notes/notebody.ts) — the same rule as the Messages fixture's real
 * typedstream bytes: a fixture holding plain text would pass against a decoder
 * that does not decode anything. Fields the decoder ignores (the CRDT
 * substrings, run timestamps, the document version) are written too, so a
 * decoder that tripped over them would fail here rather than on a real note.
 */
function varint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v >= 0x80) {
    bytes.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function int(field: number, value: number): Buffer {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function bytes(field: number, value: Buffer | string): Buffer {
  const payload = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

export type Run = {
  text: string;
  style?: number;
  indent?: number;
  /** Makes the run a checklist item, done or not. */
  checked?: boolean;
  attachment?: { id: string; type: string };
};

export const STYLE = { title: 0, heading: 1, dotted: 100, dashed: 101, numbered: 102, checklist: 103 } as const;

/** Builds the gzipped NoteStoreProto for a body made of these runs. */
export function noteBlob(runs: Run[]): Buffer {
  const text = runs.map((run) => run.text).join("");
  const runMessages = runs.map((run, i) => {
    const parts: Buffer[] = [int(1, run.text.length)];
    if (run.style !== undefined || run.checked !== undefined || run.indent !== undefined) {
      const style: Buffer[] = [];
      if (run.style !== undefined) style.push(int(1, run.style));
      if (run.indent !== undefined) style.push(int(4, run.indent));
      if (run.checked !== undefined) {
        style.push(bytes(5, Buffer.concat([bytes(1, Buffer.alloc(16, 0xab)), int(2, run.checked ? 1 : 0)])));
      }
      parts.push(bytes(2, Buffer.concat(style)));
    }
    if (run.attachment) {
      parts.push(bytes(12, Buffer.concat([bytes(1, run.attachment.id), bytes(2, run.attachment.type)])));
    }
    // A run timestamp, as every real run carries.
    parts.push(int(13, 1_700_000_000 + i));
    return bytes(5, Buffer.concat(parts));
  });
  const note = Buffer.concat([
    bytes(2, text),
    // A stand-in for the substring graph: present, nested, and ignored.
    bytes(3, Buffer.concat([bytes(1, Buffer.concat([int(1, 0), int(2, 0)])), int(2, 0)])),
    bytes(4, Buffer.concat([bytes(1, Buffer.alloc(16, 1)), int(2, 1)])),
    ...runMessages,
  ]);
  const document = Buffer.concat([int(1, 0), int(2, 0), bytes(3, note)]);
  return gzipSync(Buffer.concat([int(1, 0), bytes(2, document)]));
}

// MARK: - Store

export const NOTE_IDS = {
  groceries: "A0000000-0000-4000-8000-000000000001",
  plan: "A0000000-0000-4000-8000-000000000002",
  locked: "A0000000-0000-4000-8000-000000000003",
  softDeleted: "A0000000-0000-4000-8000-000000000004",
  inTrash: "A0000000-0000-4000-8000-000000000005",
  stub: "A0000000-0000-4000-8000-000000000006",
  garbled: "A0000000-0000-4000-8000-000000000007",
  old: "A0000000-0000-4000-8000-000000000008",
  inDeletedFolder: "A0000000-0000-4000-8000-000000000009",
} as const;

export const FOLDER_IDS = {
  notes: "F0000000-0000-4000-8000-000000000001",
  projects: "F0000000-0000-4000-8000-000000000002",
  work: "F0000000-0000-4000-8000-000000000003",
  trash: "F0000000-0000-4000-8000-000000000004",
  smart: "F0000000-0000-4000-8000-000000000005",
  deleted: "F0000000-0000-4000-8000-000000000006",
} as const;

export const ATTACHMENT_IDS = {
  diagram: "C0000000-0000-4000-8000-000000000001",
  table: "C0000000-0000-4000-8000-000000000002",
  hashtag: "C0000000-0000-4000-8000-000000000003",
} as const;

/**
 * Entity numbers and numbered columns deliberately differ from the store this
 * was verified against (ICNote 12, ZTITLE1, ZCREATIONDATE3, …): a query that
 * hard-coded either would read the wrong column here. Each family also has a
 * decoy member populated by some other entity, so a probe that picked "the
 * column with data in it" without filtering on Z_ENT picks wrong.
 */
const ENT = { account: 2, folder: 3, note: 7, attachment: 9, inline: 10, media: 11, hashtag: 13 } as const;

export const FIXTURE_COLUMNS = {
  noteTitle: "ZTITLE2",
  noteCreated: "ZCREATIONDATE1",
  noteModified: "ZMODIFICATIONDATE2",
  noteAccount: "ZACCOUNT2",
  folderTitle: "ZTITLE3",
  folderAccount: "ZACCOUNT1",
  attachmentTitle: "ZTITLE1",
  attachmentType: "ZTYPEUTI",
  inlineType: "ZTYPEUTI1",
} as const;

const SCHEMA = `
  CREATE TABLE Z_PRIMARYKEY (Z_ENT INTEGER PRIMARY KEY, Z_NAME VARCHAR, Z_SUPER INTEGER, Z_MAX INTEGER);
  CREATE TABLE ZICCLOUDSYNCINGOBJECT (
    Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER,
    ZIDENTIFIER VARCHAR, ZMARKEDFORDELETION INTEGER, ZISPASSWORDPROTECTED INTEGER, ZISPINNED INTEGER,
    ZSNIPPET VARCHAR, ZFOLDER INTEGER, ZNOTEDATA INTEGER, ZPARENT INTEGER, ZFOLDERTYPE INTEGER,
    ZSMARTFOLDERQUERYJSON VARCHAR, ZNAME VARCHAR, ZMEDIA INTEGER, ZFILENAME VARCHAR, ZUSERTITLE VARCHAR,
    ZTITLE VARCHAR, ZTITLE1 VARCHAR, ZTITLE2 VARCHAR, ZTITLE3 VARCHAR,
    ZCREATIONDATE TIMESTAMP, ZCREATIONDATE1 TIMESTAMP,
    ZMODIFICATIONDATE TIMESTAMP, ZMODIFICATIONDATE1 TIMESTAMP, ZMODIFICATIONDATE2 TIMESTAMP,
    ZACCOUNT INTEGER, ZACCOUNT1 INTEGER, ZACCOUNT2 INTEGER,
    ZTYPEUTI VARCHAR, ZTYPEUTI1 VARCHAR
  );
  CREATE TABLE ZICNOTEDATA (
    Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZNOTE INTEGER,
    ZCRYPTOINITIALIZATIONVECTOR BLOB, ZCRYPTOTAG BLOB, ZDATA BLOB
  );
`;

type Note = {
  pk: number;
  id: string;
  title: string | null;
  folder: number | null;
  body: Buffer | null;
  snippet?: string;
  created?: string;
  modified?: string;
  pinned?: boolean;
  locked?: boolean;
  deleted?: boolean;
};

/** A word placed well past any snippet, so only a full-body match finds it. */
export const DEEP_WORD = "kumquat";

export function createNotesFixture(): NotesFixture {
  const dir = mkdtempSync(join(tmpdir(), "applemailmcp-notes-"));
  const dbPath = join(dir, "NoteStore.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);

  const ent = db.prepare("INSERT INTO Z_PRIMARYKEY (Z_ENT, Z_NAME, Z_SUPER, Z_MAX) VALUES (?, ?, 0, 0)");
  ent.run(1, "ICCloudSyncingObject");
  ent.run(ENT.account, "ICAccount");
  ent.run(ENT.folder, "ICFolder");
  ent.run(ENT.note, "ICNote");
  ent.run(ENT.attachment, "ICAttachment");
  ent.run(ENT.inline, "ICInlineAttachment");
  ent.run(ENT.media, "ICMedia");
  ent.run(ENT.hashtag, "ICHashtag");

  const object = (values: Record<string, unknown>) => {
    const keys = Object.keys(values);
    db.prepare(
      `INSERT INTO ZICCLOUDSYNCINGOBJECT (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
    ).run(...(Object.values(values) as (string | number | null)[]));
  };

  object({ Z_PK: 1, Z_ENT: ENT.account, ZIDENTIFIER: "ACCOUNT-1", ZNAME: "iCloud" });
  // Decoys: another entity populating the family members notes do not use.
  object({ Z_PK: 2, Z_ENT: ENT.hashtag, ZIDENTIFIER: "TAG-1", ZTITLE: "decoy", ZCREATIONDATE: 0, ZMODIFICATIONDATE: 0, ZMODIFICATIONDATE1: 0, ZACCOUNT: 1 });
  object({ Z_PK: 3, Z_ENT: ENT.hashtag, ZIDENTIFIER: "TAG-2", ZTITLE: "decoy", ZCREATIONDATE: 0, ZMODIFICATIONDATE: 0, ZMODIFICATIONDATE1: 0, ZACCOUNT: 1 });

  const folder = (pk: number, id: string, name: string, extra: Record<string, unknown> = {}) =>
    object({ Z_PK: pk, Z_ENT: ENT.folder, ZIDENTIFIER: id, ZTITLE3: name, ZACCOUNT1: 1, ZFOLDERTYPE: 0, ZMARKEDFORDELETION: 0, ...extra });
  folder(10, FOLDER_IDS.notes, "Notes");
  folder(11, FOLDER_IDS.projects, "Projects");
  folder(12, FOLDER_IDS.work, "Work", { ZPARENT: 11 });
  folder(13, FOLDER_IDS.trash, "Recently Deleted", { ZFOLDERTYPE: 1 });
  folder(14, FOLDER_IDS.smart, "Smart", { ZSMARTFOLDERQUERYJSON: '{"tags":["x"]}' });
  folder(15, FOLDER_IDS.deleted, "Gone", { ZMARKEDFORDELETION: 1 });

  // Attachments the plan note references, one resolved through its media row.
  object({ Z_PK: 30, Z_ENT: ENT.media, ZIDENTIFIER: "MEDIA-1", ZFILENAME: "diagram.png" });
  object({ Z_PK: 31, Z_ENT: ENT.attachment, ZIDENTIFIER: ATTACHMENT_IDS.diagram, ZTYPEUTI: "public.png", ZMEDIA: 30, ZCREATIONDATE: 1 });
  object({ Z_PK: 32, Z_ENT: ENT.attachment, ZIDENTIFIER: ATTACHMENT_IDS.table, ZTYPEUTI: "com.apple.notes.table", ZCREATIONDATE: 1 });
  object({ Z_PK: 33, Z_ENT: ENT.inline, ZIDENTIFIER: ATTACHMENT_IDS.hashtag, ZTYPEUTI1: "com.apple.notes.inlinetextattachment.hashtag" });
  // An attachment title on its own column, so the attachment probe has data.
  object({ Z_PK: 34, Z_ENT: ENT.attachment, ZIDENTIFIER: "C-UNUSED", ZTYPEUTI: "public.jpeg", ZTITLE1: "unused.jpg" });

  const filler = "Background paragraph that pushes the interesting word far down the note. ".repeat(6);

  const notes: Note[] = [
    {
      pk: 100,
      id: NOTE_IDS.groceries,
      title: "Groceries",
      folder: 10,
      snippet: "Milk Eggs",
      created: "2026-09-01T08:00:00Z",
      modified: "2026-09-12T08:00:00Z",
      pinned: true,
      body: noteBlob([
        { text: "Groceries\n", style: STYLE.title },
        { text: "Milk\n", style: STYLE.checklist, checked: true },
        { text: "Eg", style: STYLE.checklist, checked: false },
        { text: "gs\n", style: STYLE.checklist, checked: false },
        { text: "Bring bags" },
      ]),
    },
    {
      pk: 101,
      id: NOTE_IDS.plan,
      title: "Project plan",
      folder: 12,
      snippet: "Background paragraph",
      created: "2026-08-01T08:00:00Z",
      modified: "2026-09-11T08:00:00Z",
      body: noteBlob([
        { text: "Project plan\n", style: STYLE.title },
        { text: `${filler}\n` },
        { text: "Design\n", style: STYLE.numbered },
        { text: "Sketch\n", style: STYLE.numbered, indent: 1 },
        { text: "Review\n", style: STYLE.numbered, indent: 1 },
        { text: "Build\n", style: STYLE.numbered },
        { text: "Loose end\n", style: STYLE.dashed },
        { text: "Dot\n", style: STYLE.dotted },
        // An astral-plane emoji is two UTF-16 code units: run lengths must
        // count it that way or the attachment lands one character late.
        { text: "See 🚀 " },
        { text: "￼", attachment: { id: ATTACHMENT_IDS.diagram, type: "public.png" } },
        { text: ` then ${DEEP_WORD} tree\n` },
        { text: "￼", attachment: { id: ATTACHMENT_IDS.table, type: "com.apple.notes.table" } },
        { text: " and " },
        { text: "￼", attachment: { id: ATTACHMENT_IDS.hashtag, type: "com.apple.notes.inlinetextattachment.hashtag" } },
        { text: " and " },
        { text: "￼", attachment: { id: "C-MISSING", type: "public.jpeg" } },
      ]),
    },
    {
      pk: 102,
      id: NOTE_IDS.locked,
      title: `Locked ${DEEP_WORD} diary`,
      folder: 10,
      created: "2026-07-01T08:00:00Z",
      modified: "2026-09-10T08:00:00Z",
      locked: true,
      // An encrypted body: no gzip magic, and must never be handed to the decoder.
      body: Buffer.from(`5b4a${"00".repeat(40)}`, "hex"),
    },
    {
      pk: 103,
      id: NOTE_IDS.softDeleted,
      title: `Soft-deleted ${DEEP_WORD}`,
      folder: 10,
      modified: "2026-09-13T08:00:00Z",
      deleted: true,
      body: noteBlob([{ text: `Soft-deleted ${DEEP_WORD}` }]),
    },
    {
      pk: 104,
      id: NOTE_IDS.inTrash,
      title: "Binned",
      folder: 13,
      modified: "2026-09-09T08:00:00Z",
      body: noteBlob([{ text: `Binned\nthrew away the ${DEEP_WORD}` }]),
    },
    { pk: 105, id: NOTE_IDS.stub, title: null, folder: null, body: null },
    {
      pk: 106,
      id: NOTE_IDS.garbled,
      title: "Garbled",
      folder: 10,
      modified: "2026-09-08T08:00:00Z",
      // gzip around bytes that are not the protobuf layout.
      body: gzipSync(Buffer.from([0x0f, 0xff, 0xff])),
    },
    {
      pk: 107,
      id: NOTE_IDS.old,
      title: "Old note",
      folder: 10,
      created: "2020-01-01T08:00:00Z",
      modified: "2020-01-02T08:00:00Z",
      body: noteBlob([{ text: "Old note\nfrom long ago" }]),
    },
    {
      pk: 108,
      id: NOTE_IDS.inDeletedFolder,
      title: "In a deleted folder",
      folder: 15,
      modified: "2026-09-07T08:00:00Z",
      body: noteBlob([{ text: "In a deleted folder" }]),
    },
  ];

  const insertData = db.prepare("INSERT INTO ZICNOTEDATA (Z_PK, Z_ENT, Z_OPT, ZNOTE, ZDATA) VALUES (?, 19, 1, ?, ?)");
  for (const note of notes) {
    insertData.run(note.pk + 1000, note.pk, note.body);
    object({
      Z_PK: note.pk,
      Z_ENT: ENT.note,
      ZIDENTIFIER: note.id,
      ZTITLE2: note.title,
      ZSNIPPET: note.snippet ?? null,
      ZFOLDER: note.folder,
      ZNOTEDATA: note.pk + 1000,
      ZACCOUNT2: 1,
      ZCREATIONDATE1: note.created ? apple(note.created) : null,
      ZMODIFICATIONDATE2: note.modified ? apple(note.modified) : null,
      ZISPINNED: note.pinned ? 1 : 0,
      ZISPASSWORDPROTECTED: note.locked ? 1 : 0,
      ZMARKEDFORDELETION: note.deleted ? 1 : 0,
    });
  }
  db.close();
  return { dir, dbPath };
}
