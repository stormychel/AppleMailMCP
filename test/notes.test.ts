//
//  notes.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 15/10/2026.
//

// Bare-date bounds mean a local day, so the zone is pinned before anything
// reads the clock.
process.env.TZ = "Europe/Brussels";

import assert from "node:assert/strict";
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { after, describe, it } from "node:test";
import { parseRangeBound } from "../src/calendar/format.ts";
import { MAX_KEPT_FIELDS, parseNoteBody, readFields, renderNoteText } from "../src/notes/notebody.ts";
import { getNote, listNoteFolders, searchNotes } from "../src/notes/notes.ts";
import { openNotesSession, type NotesSession } from "../src/notes/session.ts";
import {
  ATTACHMENT_IDS,
  createNotesFixture,
  DEEP_WORD,
  FIXTURE_COLUMNS,
  FOLDER_IDS,
  NOTE_IDS,
  noteBlob,
  STYLE,
} from "./notes-fixture.ts";

const fixture = createNotesFixture();

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

function withSession<T>(fn: (session: NotesSession) => T, dbPath = fixture.dbPath): T {
  const session = openNotesSession({ dbPath });
  try {
    return fn(session);
  } finally {
    session.close();
  }
}

/** A copy of the fixture altered by `sql`, for schema-drift cases. */
function drifted(name: string, sql: string): string {
  const path = join(fixture.dir, name);
  copyFileSync(fixture.dbPath, path);
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
  return path;
}

/** A length-delimited protobuf field, for hand-built hostile blobs. */
function lengthField(field: number, payload: Buffer): Buffer {
  const length: number[] = [];
  let v = payload.length;
  while (v >= 0x80) {
    length.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  length.push(v);
  return Buffer.concat([Buffer.from([field * 8 + 2, ...length]), payload]);
}

/** A gzipped NoteStoreProto around raw Note bytes. */
function wrapNote(note: Buffer): Buffer {
  return gzipSync(lengthField(2, lengthField(3, note)));
}

const bare =(ref: { id: string; type: string | null } | null) => (ref ? `[${ref.type}]` : "[?]");

describe("note body decoder", () => {
  it("decodes the text and keeps checklist state", () => {
    const doc = parseNoteBody(
      noteBlob([
        { text: "Title\n", style: STYLE.title },
        { text: "Done\n", style: STYLE.checklist, checked: true },
        { text: "Open", style: STYLE.checklist, checked: false },
      ]),
    );
    assert.ok(doc);
    assert.equal(doc.text, "Title\nDone\nOpen");
    assert.equal(renderNoteText(doc, bare), "Title\n- [x] Done\n- [ ] Open");
  });

  it("numbers list items per indent level and marks dashed and dotted ones", () => {
    const doc = parseNoteBody(
      noteBlob([
        { text: "One\n", style: STYLE.numbered },
        { text: "One.a\n", style: STYLE.numbered, indent: 1 },
        { text: "One.b\n", style: STYLE.numbered, indent: 1 },
        { text: "Two\n", style: STYLE.numbered },
        { text: "plain\n" },
        { text: "Again\n", style: STYLE.numbered },
        { text: "dash\n", style: STYLE.dashed },
        { text: "dot", style: STYLE.dotted },
      ]),
    )!;
    assert.equal(
      renderNoteText(doc, bare),
      "1. One\n  1. One.a\n  2. One.b\n2. Two\nplain\n1. Again\n- dash\n• dot",
    );
  });

  it("keeps an outer numbered list counting across an indented bullet", () => {
    const doc = parseNoteBody(
      noteBlob([
        { text: "a\n", style: STYLE.numbered },
        { text: "x\n", style: STYLE.dashed, indent: 1 },
        { text: "b\n", style: STYLE.numbered },
        { text: "c\n", style: STYLE.numbered, indent: 1 },
        { text: "y\n", style: STYLE.dashed, indent: 1 },
        { text: "d\n", style: STYLE.numbered, indent: 1 },
        { text: "e\n", style: STYLE.numbered },
        { text: "bullet\n", style: STYLE.dashed },
        { text: "f\n", style: STYLE.numbered },
      ]),
    )!;
    assert.equal(
      renderNoteText(doc, bare),
      "1. a\n  - x\n2. b\n  1. c\n  - y\n  1. d\n3. e\n- bullet\n1. f",
    );
  });

  it("refuses a blob made of more kept fields than any real note, instead of exhausting the heap", () => {
    // Two bytes per empty attribute run: tiny once gzipped, millions of objects if materialised.
    const runs = Buffer.alloc((MAX_KEPT_FIELDS + 1) * 2);
    for (let i = 0; i < runs.length; i += 2) {
      runs[i] = 0x2a;
    }
    const blob = wrapNote(Buffer.concat([lengthField(2, Buffer.from("x")), runs]));
    assert.ok(blob.length < 64 * 1024, `fixture blob should be small, is ${blob.length}`);
    assert.equal(parseNoteBody(blob), null);
  });

  it("walks past fields it does not read without counting them", () => {
    // A million run timestamps' worth of field 13 at the note level: skipped, not kept.
    const noise = Buffer.alloc(1_000_000 * 2);
    for (let i = 0; i < noise.length; i += 2) {
      noise[i] = 0x68;
    }
    const doc = parseNoteBody(wrapNote(Buffer.concat([lengthField(2, Buffer.from("hello")), noise])));
    assert.equal(doc?.text, "hello");
  });

  it("counts run lengths in UTF-16 code units, so an attachment after an emoji lands in place", () => {
    const doc = parseNoteBody(
      noteBlob([
        { text: "🚀 " },
        { text: "￼", attachment: { id: "X", type: "public.png" } },
        { text: " after" },
      ]),
    )!;
    assert.equal(renderNoteText(doc, bare), "🚀 [public.png] after");
  });

  it("returns null for anything that is not a gzipped note document", () => {
    assert.equal(parseNoteBody(null), null);
    assert.equal(parseNoteBody(Buffer.from("plain text")), null);
    // The shape of a locked note's body: AES-wrapped, no gzip magic.
    assert.equal(parseNoteBody(Buffer.from("5b4a0000", "hex")), null);
    assert.equal(parseNoteBody(gzipSync(Buffer.from([0x0f, 0xff, 0xff]))), null);
    // A length-delimited field claiming more bytes than exist.
    assert.equal(parseNoteBody(gzipSync(Buffer.from([0x12, 0x7f, 0x01]))), null);
  });

  it("accepts a Uint8Array, as node:sqlite returns blobs", () => {
    const blob = noteBlob([{ text: "hello" }]);
    assert.equal(parseNoteBody(new Uint8Array(blob))?.text, "hello");
  });

  it("rejects truncated varints and group wire types", () => {
    assert.throws(() => readFields(Buffer.from([0x08, 0x80])), /truncated varint/);
    assert.throws(() => readFields(Buffer.from([0x0b])), /wire type 3/);
  });
});

describe("session", () => {
  it("resolves entity numbers and numbered columns by probing, not by assumption", () => {
    withSession((session) => {
      assert.deepEqual(session.schema.columns, FIXTURE_COLUMNS);
      assert.equal(session.schema.entities.note, 7);
      assert.equal(session.schema.entities.folder, 3);
    });
  });

  it("opens fixtures in place, not through a snapshot", () => {
    withSession((session) => assert.equal(session.index.openedViaSnapshot, false));
  });

  it("names a missing column instead of guessing", () => {
    const path = drifted("NoteStore-drift.sqlite", "ALTER TABLE ZICCLOUDSYNCINGOBJECT DROP COLUMN ZSNIPPET");
    assert.throws(() => openNotesSession({ dbPath: path }), /ZICCLOUDSYNCINGOBJECT\.ZSNIPPET/);
  });

  it("names a numbered family with no member at all", () => {
    const path = drifted(
      "NoteStore-nodates.sqlite",
      `ALTER TABLE ZICCLOUDSYNCINGOBJECT DROP COLUMN ZMODIFICATIONDATE;
       ALTER TABLE ZICCLOUDSYNCINGOBJECT DROP COLUMN ZMODIFICATIONDATE1;
       ALTER TABLE ZICCLOUDSYNCINGOBJECT DROP COLUMN ZMODIFICATIONDATE2;`,
    );
    assert.throws(() => openNotesSession({ dbPath: path }), /ZMODIFICATIONDATE\* for ICNote/);
  });

  it("names a missing table and a missing entity", () => {
    const noTable = drifted("NoteStore-notable.sqlite", "DROP TABLE ZICNOTEDATA");
    assert.throws(() => openNotesSession({ dbPath: noTable }), /missing tables ZICNOTEDATA/);
    const noEntity = drifted("NoteStore-noent.sqlite", "DELETE FROM Z_PRIMARYKEY WHERE Z_NAME = 'ICFolder'");
    assert.throws(() => openNotesSession({ dbPath: noEntity }), /no ICFolder entity/);
  });
});

describe("listNoteFolders", () => {
  it("lists folders with account, parent, type and note counts, without deleted folders", () => {
    const result = withSession(listNoteFolders);
    const byName = new Map(result.folders.map((f) => [f.name, f]));
    assert.deepEqual([...byName.keys()].sort(), ["Notes", "Projects", "Recently Deleted", "Smart", "Work"]);
    assert.equal(byName.get("Work")!.parentId, FOLDER_IDS.projects);
    assert.equal(byName.get("Work")!.parentName, "Projects");
    assert.equal(byName.get("Work")!.account, "iCloud");
    assert.equal(byName.get("Recently Deleted")!.type, "recently-deleted");
    assert.equal(byName.get("Smart")!.smart, true);
    // Groceries, Locked, Garbled, Old — not the soft-deleted one.
    assert.equal(byName.get("Notes")!.noteCount, 4);
    assert.equal(byName.get("Work")!.noteCount, 1);
  });

  it("counts the unfetched placeholders rather than hiding them", () => {
    const result = withSession(listNoteFolders);
    assert.equal(result.unfetchedNotes, 1);
    assert.match(result.unfetchedNote, /never downloaded/);
  });
});

describe("searchNotes", () => {
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

  it("lists most recently modified first, leaving out deleted, binned and placeholder notes", () => {
    const result = withSession((session) => searchNotes(session));
    assert.deepEqual(ids(result.notes), [
      NOTE_IDS.groceries,
      NOTE_IDS.plan,
      NOTE_IDS.locked,
      NOTE_IDS.garbled,
      NOTE_IDS.old,
    ]);
    assert.equal(result.unfetchedNotes, 1);
    assert.equal(result.exhausted, true);
  });

  it("matches a word deep in a decoded body, and a locked note by its title only", () => {
    const result = withSession((session) => searchNotes(session, { text: DEEP_WORD.toUpperCase() }));
    assert.deepEqual(ids(result.notes), [NOTE_IDS.plan, NOTE_IDS.locked]);
    const plan = result.notes[0];
    assert.ok(plan.snippet?.includes(DEEP_WORD), "snippet should show the match, not the start of the note");
    assert.equal(result.notes[1].locked, true);
    assert.equal(result.lockedTitleOnly, 1);
    assert.equal(result.undecodable, 1);
    assert.equal(result.exhausted, true);
    assert.equal(result.scanTruncated, false);
  });

  it("matches attachment names, since they are part of the rendered body", () => {
    const result = withSession((session) => searchNotes(session, { text: "diagram.png" }));
    assert.deepEqual(ids(result.notes), [NOTE_IDS.plan]);
  });

  it("includes Recently Deleted on request, or when a folder is named", () => {
    withSession((session) => {
      assert.deepEqual(ids(searchNotes(session, { text: "threw away", includeDeleted: true }).notes), [NOTE_IDS.inTrash]);
      assert.deepEqual(ids(searchNotes(session, { folder: "Recently" }).notes), [NOTE_IDS.inTrash]);
      assert.deepEqual(ids(searchNotes(session, { text: "threw away" }).notes), []);
    });
  });

  it("filters by folder name or id", () => {
    withSession((session) => {
      assert.deepEqual(ids(searchNotes(session, { folder: "work" }).notes), [NOTE_IDS.plan]);
      assert.deepEqual(ids(searchNotes(session, { folder: FOLDER_IDS.work.toLowerCase() }).notes), [NOTE_IDS.plan]);
    });
  });

  it("filters by modification date, a bare date meaning the local day", () => {
    const result = withSession((session) =>
      searchNotes(session, {
        modifiedFrom: parseRangeBound("2020-01-01", "from"),
        modifiedTo: parseRangeBound("2020-12-31", "to"),
      }),
    );
    assert.deepEqual(ids(result.notes), [NOTE_IDS.old]);
  });

  it("says when the scan stopped rather than ran out", () => {
    const result = withSession((session) => searchNotes(session, { text: "no-such-word" }, { maxScan: 2 }));
    assert.equal(result.count, 0);
    assert.equal(result.scanned, 2);
    assert.equal(result.scanTruncated, true);
    assert.equal(result.exhausted, false);
    assert.match(result.note, /not found locally/);
  });

  it("stops at the limit and does not claim exhaustion", () => {
    const result = withSession((session) => searchNotes(session, { text: "o", limit: 1 }));
    assert.equal(result.count, 1);
    assert.equal(result.exhausted, false);
  });
});

describe("getNote", () => {
  it("returns the decoded body with list structure and named attachments", () => {
    const note = withSession((session) => getNote(session, NOTE_IDS.plan));
    assert.equal(note.bodyStatus, "decoded");
    assert.equal(note.folder, "Work");
    assert.equal(note.account, "iCloud");
    assert.equal(note.created, "2026-08-01T08:00:00.000Z");
    assert.match(note.body!, /\n1\. Design\n {2}1\. Sketch\n {2}2\. Review\n2\. Build\n- Loose end\n• Dot\n/);
    assert.match(note.body!, /See 🚀 \[attachment: diagram\.png \(public\.png\)\] then kumquat tree/);
    assert.match(note.body!, /\[attachment: com\.apple\.notes\.table\] and \[attachment: com\.apple\.notes\.inlinetextattachment\.hashtag\]/);
    assert.ok(!note.body!.includes("￼"));
    assert.deepEqual(note.attachments, [
      { id: ATTACHMENT_IDS.diagram, type: "public.png", name: "diagram.png" },
      { id: ATTACHMENT_IDS.table, type: "com.apple.notes.table", name: null },
      { id: ATTACHMENT_IDS.hashtag, type: "com.apple.notes.inlinetextattachment.hashtag", name: null },
      // Gone from the table: the body's own type stands in.
      { id: "C-MISSING", type: "public.jpeg", name: null },
    ]);
  });

  it("renders checklist state", () => {
    const note = withSession((session) => getNote(session, NOTE_IDS.groceries.toLowerCase()));
    assert.equal(note.body, "Groceries\n- [x] Milk\n- [ ] Eggs\nBring bags");
    assert.equal(note.pinned, true);
  });

  it("returns a locked note as metadata only", () => {
    const note = withSession((session) => getNote(session, NOTE_IDS.locked));
    assert.equal(note.locked, true);
    assert.equal(note.bodyStatus, "locked");
    assert.equal(note.body, null);
    assert.equal(note.title, `Locked ${DEEP_WORD} diary`);
  });

  it("reports a placeholder and an undecodable body for what they are", () => {
    withSession((session) => {
      const stub = getNote(session, NOTE_IDS.stub);
      assert.equal(stub.bodyStatus, "unfetched");
      assert.equal(stub.title, null);
      const garbled = getNote(session, NOTE_IDS.garbled);
      assert.equal(garbled.bodyStatus, "undecodable");
      assert.equal(garbled.body, null);
    });
  });

  it("slices a long body with a continuation offset", () => {
    withSession((session) => {
      const first = getNote(session, NOTE_IDS.plan, { maxChars: 50 });
      assert.equal(first.body!.length, 50);
      assert.equal(first.bodyTruncated, true);
      assert.equal(first.nextOffset, 50);
      const full = getNote(session, NOTE_IDS.plan).body!;
      const rest = getNote(session, NOTE_IDS.plan, { offset: first.nextOffset!, maxChars: 20000 });
      assert.equal(first.body! + rest.body!, full);
      assert.equal(rest.nextOffset, null);
    });
  });

  it("never splits a surrogate pair across pages", () => {
    withSession((session) => {
      const full = getNote(session, NOTE_IDS.plan).body!;
      const at = full.indexOf("🚀");
      assert.ok(at > 0);
      // A cut one code unit into the emoji moves back to before it.
      const first = getNote(session, NOTE_IDS.plan, { maxChars: at + 1 });
      assert.equal(first.body, full.slice(0, at));
      assert.equal(first.nextOffset, at);
      // A one-character page on the emoji takes the whole pair rather than stalling.
      const pair = getNote(session, NOTE_IDS.plan, { offset: at, maxChars: 1 });
      assert.equal(pair.body, "🚀");
      assert.equal(pair.nextOffset, at + 2);
      const rest = getNote(session, NOTE_IDS.plan, { offset: first.nextOffset!, maxChars: 20000 });
      assert.equal(first.body! + rest.body!, full);
    });
  });

  it("does not return soft-deleted notes or notes in a deleted folder, and rejects a bad id", () => {
    withSession((session) => {
      assert.throws(() => getNote(session, NOTE_IDS.softDeleted), /not found locally/);
      assert.throws(() => getNote(session, NOTE_IDS.inDeletedFolder), /not found locally/);
      assert.throws(() => getNote(session, "not-a-uuid"), /Invalid note id/);
    });
  });
});
