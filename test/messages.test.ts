//
//  messages.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 09/09/2026.
//

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { openIndex } from "../src/db.ts";
import {
  appleDateToIso,
  appleDateToUnix,
  isReactionType,
  resolveReaction,
  systemEventLabel,
} from "../src/messages/format.ts";
import {
  decodeCursor,
  getConversation,
  listChats,
  listHandles,
  MAX_SCAN,
  searchMessages,
} from "../src/messages/messages.ts";
import { openMessagesSession } from "../src/messages/session.ts";
import { isInsideLiveMessagesStore, messagesRootForHome } from "../src/messages/store.ts";
import { decodeAttributedBody, isPlaceholderOnly, messageText } from "../src/messages/typedstream.ts";
import {
  appleNanos,
  CHAT_IDS,
  createMessagesFixture,
  LONG_BODY,
  MESSAGE_IDS,
  typedstream,
} from "./messages-fixture.ts";

const fixture = createMessagesFixture();

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

function withIndex<T>(fn: (index: ReturnType<typeof openMessagesSession>["index"], store: ReturnType<typeof openMessagesSession>["store"]) => T): T {
  const session = openMessagesSession({ dbPath: fixture.dbPath });
  try {
    return fn(session.index, session.store);
  } finally {
    session.close();
  }
}

describe("typedstream decoding", () => {
  it("recovers a short body, where the length is a literal byte", () => {
    assert.equal(decodeAttributedBody(typedstream("hello")), "hello");
  });

  it("recovers a body long enough to need the uint16 length marker", () => {
    // Anything over 0x7f bytes switches to 0x81 + uint16; a decoder that only
    // handled the literal byte would return 129 characters of a 400-byte message.
    assert.ok(LONG_BODY.length > 0x7f);
    assert.equal(decodeAttributedBody(typedstream(LONG_BODY)), LONG_BODY);
  });

  it("round-trips multi-byte UTF-8, where byte length and character count differ", () => {
    const text = "Loved “Pfff mijn collega” 🎉 — naïve";
    assert.notEqual(Buffer.byteLength(text, "utf8"), text.length);
    assert.equal(decodeAttributedBody(typedstream(text)), text);
  });

  it("never returns an attribute name as the message body", () => {
    // The blob carries __kIMMessagePartAttributeName after the text. A decoder
    // that scanned for printable runs instead of parsing would surface it.
    const decoded = decodeAttributedBody(typedstream("real body"));
    assert.equal(decoded, "real body");
    assert.doesNotMatch(decoded ?? "", /__kIM/);
  });

  it("accepts the Uint8Array node:sqlite actually returns, not just a Buffer", () => {
    const blob = typedstream("from sqlite");
    assert.ok(blob instanceof Uint8Array);
    assert.equal(Buffer.isBuffer(blob), false);
    assert.equal(decodeAttributedBody(blob), "from sqlite");
  });

  it("returns null rather than a guess for anything that is not a typedstream", () => {
    assert.equal(decodeAttributedBody(null), null);
    assert.equal(decodeAttributedBody(undefined), null);
    assert.equal(decodeAttributedBody(new Uint8Array([1, 2, 3])), null);
    assert.equal(decodeAttributedBody(Buffer.from("bplist00 not a typedstream")), null);
  });

  it("does not read past the end of a blob whose length field overruns it", () => {
    // Cut inside the declared string, so the length field promises more bytes
    // than remain. The decoder must refuse rather than read whatever follows.
    const blob = Buffer.from(typedstream("truncate me at a known offset"));
    const upToText = blob.indexOf(Buffer.from("truncate me", "utf8"));
    assert.ok(upToText > 0);
    assert.equal(decodeAttributedBody(blob.subarray(0, upToText + 4)), null);
  });

  it("prefers the text column when both are present", () => {
    assert.equal(messageText("column", typedstream("blob")), "column");
    assert.equal(messageText("", typedstream("blob")), "blob");
    assert.equal(messageText(null, typedstream("blob")), "blob");
  });

  it("recognises an attachment-only body", () => {
    assert.equal(isPlaceholderOnly("￼"), true);
    assert.equal(isPlaceholderOnly("￼￼ "), true);
    assert.equal(isPlaceholderOnly("￼ caption"), false);
  });
});

describe("messages dates", () => {
  it("converts the 2001 reference date, not the unix epoch", () => {
    // 2026-09-01T10:00:00Z is 1788256800 unix and 809949600 on Apple's scale.
    assert.equal(appleDateToUnix(809_949_600), 1_788_256_800);
    assert.equal(appleDateToIso(809_949_600), "2026-09-01T10:00:00.000Z");
  });

  it("reads both the nanosecond and the second scale", () => {
    // A store migrated across macOS 10.13 carries both.
    assert.equal(appleDateToIso(809_949_600 * 1e9), "2026-09-01T10:00:00.000Z");
    assert.equal(appleDateToIso(809_949_600), "2026-09-01T10:00:00.000Z");
  });

  it("treats a missing date as absent rather than as 2001", () => {
    assert.equal(appleDateToIso(0), null);
    assert.equal(appleDateToIso(null), null);
    assert.equal(appleDateToIso(undefined), null);
  });

  it("survives a nanosecond date beyond the safe integer range", () => {
    // The raw column exceeds 2^53, which node:sqlite refuses to narrow. The
    // scaling happens in SQL, so reading a row at all proves it works.
    assert.ok(appleNanos("2026-09-01T10:00:00Z") > Number.MAX_SAFE_INTEGER);
    withIndex((index, store) => {
      const result = searchMessages(index, { limit: 5 }, { store });
      assert.ok(result.messages.every((row) => row.date !== null || row.id === 0));
    });
  });
});

describe("reactions", () => {
  it("maps the classic tapbacks and their removals in order", () => {
    const names = ["love", "like", "dislike", "laugh", "emphasize", "question"];
    names.forEach((name, offset) => {
      const add = resolveReaction(2000 + offset, "p:0/TARGET", null);
      assert.deepEqual(add, { action: "add", kind: "classic", type: name, emoji: null, targetGuid: "TARGET" });
      const remove = resolveReaction(3000 + offset, "p:0/TARGET", null);
      assert.deepEqual(remove, { action: "remove", kind: "classic", type: name, emoji: null, targetGuid: "TARGET" });
    });
  });

  it("maps the emoji tapbacks macOS 14 added", () => {
    assert.deepEqual(resolveReaction(2006, "bp:TARGET", "🎉"), {
      action: "add", kind: "emoji", type: null, emoji: "🎉", targetGuid: "TARGET",
    });
    assert.equal(resolveReaction(3006, "bp:TARGET", "🎉")?.action, "remove");
  });

  it("maps a sticker stuck onto a message", () => {
    assert.equal(resolveReaction(1000, "p:0/TARGET", null)?.kind, "sticker");
  });

  it("returns null for a type it does not know, rather than a neighbouring one", () => {
    // 2007 and 4000 both occur on a real store and neither is a tapback this
    // code understands; reporting them as "question" would be a lie.
    assert.equal(resolveReaction(2007, "p:0/TARGET", null), null);
    assert.equal(resolveReaction(4000, "p:0/TARGET", null), null);
    assert.equal(resolveReaction(0, null, null), null);
    assert.equal(resolveReaction(null, null, null), null);
  });

  it("strips the part prefix so the target joins against message.guid", () => {
    assert.equal(resolveReaction(2000, "p:0/ABC-123", null)?.targetGuid, "ABC-123");
    assert.equal(resolveReaction(2000, "bp:ABC-123", null)?.targetGuid, "ABC-123");
    assert.equal(resolveReaction(2000, "ABC-123", null)?.targetGuid, "ABC-123");
    assert.equal(resolveReaction(2000, "", null)?.targetGuid, null);
  });

  it("classifies exactly the rows a plain search should skip", () => {
    assert.equal(isReactionType(1000), true);
    assert.equal(isReactionType(2003), true);
    assert.equal(isReactionType(3006), true);
    assert.equal(isReactionType(0), false);
    assert.equal(isReactionType(null), false);
    assert.equal(isReactionType(4000), false);
  });
});

describe("system events", () => {
  it("names only what a real store establishes", () => {
    assert.equal(systemEventLabel(1, 0, null), "participant added");
    assert.equal(systemEventLabel(1, 1, null), "participant removed");
    assert.equal(systemEventLabel(2, 0, "Team Chat"), "group renamed to Team Chat");
    assert.equal(systemEventLabel(2, 0, null), "group renamed");
    assert.equal(systemEventLabel(3, 4, null), "participant left");
  });

  it("says which type an unexplained event was instead of guessing", () => {
    assert.equal(systemEventLabel(4, 0, null), "chat event (item_type 4)");
    assert.equal(systemEventLabel(6, 0, null), "chat event (item_type 6)");
  });

  it("is absent for an ordinary message", () => {
    assert.equal(systemEventLabel(0, 0, null), null);
    assert.equal(systemEventLabel(null, null, null), null);
  });
});

describe("search", () => {
  it("finds text that exists only in the attributedBody blob", () => {
    // The regression that matters: on a real store 96% of messages have no
    // usable text column, so a SQL-only search reports "not found" for almost
    // everything. "MacBook" is in the blob and nowhere else in the fixture.
    withIndex((index, store) => {
      const result = searchMessages(index, { text: "macbook" }, { store });
      assert.equal(result.count, 1);
      assert.equal(result.messages[0].id, MESSAGE_IDS.blobOnly);
      assert.equal(result.messages[0].text, "The MacBook arrives Tuesday");
      assert.equal(result.messages[0].decoded, true);
    });
  });

  it("matches case-insensitively", () => {
    withIndex((index, store) => {
      for (const needle of ["MACBOOK", "macbook", "MacBook"]) {
        assert.equal(searchMessages(index, { text: needle }, { store }).count, 1);
      }
    });
  });

  it("does not mark a text-column row as decoded", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { text: "Plain column" }, { store });
      assert.equal(result.count, 1);
      assert.equal(result.messages[0].decoded, undefined);
    });
  });

  it("excludes tapbacks and system events unless asked", () => {
    withIndex((index, store) => {
      const plain = searchMessages(index, { limit: 50 }, { store });
      const ids = plain.messages.map((row) => row.id);
      assert.ok(!ids.includes(MESSAGE_IDS.tapback));
      assert.ok(!ids.includes(MESSAGE_IDS.emojiTapback));
      assert.ok(!ids.includes(MESSAGE_IDS.rename));

      const withReactions = searchMessages(index, { includeReactions: true, limit: 50 }, { store });
      assert.ok(withReactions.messages.some((row) => row.id === MESSAGE_IDS.tapback));

      const withEvents = searchMessages(index, { includeSystemEvents: true, limit: 50 }, { store });
      assert.ok(withEvents.messages.some((row) => row.id === MESSAGE_IDS.rename));
    });
  });

  it("attaches the decoded reaction to a tapback row", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { includeReactions: true, limit: 50 }, { store });
      const tapback = result.messages.find((row) => row.id === MESSAGE_IDS.tapback);
      assert.equal(tapback?.reaction?.type, "laugh");
      assert.equal(tapback?.reaction?.action, "add");
      assert.equal(tapback?.reaction?.targetGuid, "GUID-BLOB");
    });
  });

  it("reports an attachment-only message as an attachment, not as empty text", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { withAttachments: true, limit: 10 }, { store });
      const row = result.messages.find((r) => r.id === MESSAGE_IDS.attachmentOnly);
      assert.equal(row?.text, null);
      assert.equal(row?.attachments.length, 1);
      assert.equal(row?.attachments[0].name, "photo.png");
      assert.equal(row?.attachments[0].bytes, 4242);
    });
  });

  it("resolves the literal ~ against the store's own attachments directory", () => {
    // Not by stripping "/Library/Messages" off the root: an explicit --db need
    // not live under it, and the strip would silently no-op and invent a
    // Library/Messages path under the fixture directory.
    withIndex((index, store) => {
      const result = searchMessages(index, { withAttachments: true, limit: 10 }, { store });
      const path = result.messages[0].attachments[0].path ?? "";
      assert.doesNotMatch(path, /^~/);
      assert.doesNotMatch(path, /Library\/Messages/);
      assert.equal(path, join(store!.attachmentsDir, "aa/00/ATT-1/photo.png"));
    });
  });


  it("filters by direction, service and sender", () => {
    withIndex((index, store) => {
      const sent = searchMessages(index, { isFromMe: true, limit: 50 }, { store });
      assert.ok(sent.messages.every((row) => row.isFromMe && row.from === "me"));

      const sms = searchMessages(index, { service: "SMS", limit: 50 }, { store });
      assert.equal(sms.count, 1);
      assert.equal(sms.messages[0].id, MESSAGE_IDS.ancient);

      const from = searchMessages(index, { from: "someone@example.com", limit: 50 }, { store });
      assert.ok(from.messages.every((row) => row.from === "someone@example.com"));
    });
  });

  it("bounds a date range against the raw nanosecond column", () => {
    withIndex((index, store) => {
      const after = Math.floor(Date.parse("2026-09-05T00:00:00Z") / 1000);
      const result = searchMessages(index, { after, limit: 50 }, { store });
      assert.ok(result.count > 0);
      assert.ok(result.messages.every((row) => Date.parse(row.date ?? "") >= after * 1000));
    });
  });

  it("finds a pre-10.13 row whose date is on the seconds scale", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { text: "old scale", limit: 5 }, { store });
      assert.equal(result.count, 1);
      assert.equal(result.messages[0].date, "2012-06-01T08:00:00.000Z");
    });
  });

  it("reports a truthful zero result and how far it looked", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { text: "definitely-not-present" }, { store });
      assert.equal(result.count, 0);
      assert.match(result.note, /not found locally/);
      assert.ok(result.scanned > 0);
      assert.equal(result.scanTruncated, false);
    });
  });

  it("stops early once the limit is met instead of scanning the archive", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { limit: 1 }, { store });
      assert.equal(result.count, 1);
      assert.equal(result.scanned, 1);
    });
  });

  it("keeps a scan ceiling so an unmatched query cannot run unbounded", () => {
    // Driven through an injected ceiling: the fixture holds a couple of dozen
    // messages, so asserting `scanned <= 60000` against the real constant would
    // pass with the ceiling deleted entirely.
    assert.ok(MAX_SCAN > 0);
    withIndex((index, store) => {
      const result = searchMessages(index, { text: "definitely-not-present" }, { store, maxScan: 3 });
      assert.equal(result.scanned, 3);
      assert.equal(result.scanTruncated, true);
      assert.equal(result.exhausted, false);
      assert.equal(result.count, 0);
      // And the note must still not claim the archive was searched.
      assert.match(result.note, /not found locally/);
    });
  });

  it("does not report a truncated scan when the ceiling is not reached", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { text: "definitely-not-present" }, { store, maxScan: 10_000 });
      assert.equal(result.scanTruncated, false);
      assert.equal(result.exhausted, true);
    });
  });

  it("truncates a long body to a snippet and says so", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { text: "needle-in-a-long-body" }, { store });
      assert.equal(result.count, 1);
      assert.equal(result.messages[0].truncated, true);
      assert.ok((result.messages[0].text ?? "").length < LONG_BODY.length);
    });
  });

  it("surfaces an edit timestamp", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { text: "typo" }, { store });
      assert.equal(result.messages[0].edited, "2026-09-08T10:05:00.000Z");
    });
  });
});

describe("conversation", () => {
  it("returns a chat oldest-first with full bodies", () => {
    withIndex((index, store) => {
      const result = getConversation(index, CHAT_IDS.group, { store });
      const dates = result.messages.map((row) => Date.parse(row.date ?? ""));
      assert.deepEqual(dates, [...dates].sort((a, b) => a - b));
      const long = result.messages.find((row) => row.id === MESSAGE_IDS.long);
      assert.equal(long?.text, LONG_BODY);
      assert.equal(long?.truncated, undefined);
    });
  });

  it("describes the chat it returned", () => {
    withIndex((index, store) => {
      const result = getConversation(index, CHAT_IDS.group, { store });
      assert.equal(result.chat?.name, "Team Chat");
      assert.equal(result.chat?.isGroup, true);
      assert.deepEqual(result.chat?.participants, ["+32486902758", "someone@example.com"]);
    });
  });

  it("honours maxChars", () => {
    withIndex((index, store) => {
      const result = getConversation(index, CHAT_IDS.group, { maxChars: 10, store });
      const long = result.messages.find((row) => row.id === MESSAGE_IDS.long);
      assert.equal(long?.text?.length, 10);
      assert.equal(long?.truncated, true);
    });
  });

  it("pages backwards with before", () => {
    withIndex((index, store) => {
      const all = getConversation(index, CHAT_IDS.direct, { store });
      const newest = Math.max(...all.messages.map((row) => Date.parse(row.date ?? "")));
      const older = getConversation(index, CHAT_IDS.direct, {
        before: Math.floor(newest / 1000) - 1,
        store,
      });
      assert.ok(older.count < all.count);
    });
  });

  it("refuses a chat id that does not exist rather than returning nothing", () => {
    withIndex((index, store) => {
      assert.throws(() => getConversation(index, 99_999, { store }), /No chat with ROWID 99999/);
    });
  });
});

describe("date bounds across both scales", () => {
  const bound = (iso: string) => Math.floor(Date.parse(iso) / 1000);
  const ANCIENT = "Sent on the old scale"; // stored on the pre-10.13 seconds scale

  it("includes a seconds-scale row that is genuinely after the bound", () => {
    // Regression: bounds were compared against the raw nanosecond column, so a
    // 2012 message stored in seconds fell below every modern bound and was
    // silently dropped from a range that does contain it.
    withIndex((index, store) => {
      const result = searchMessages(index, { after: bound("2005-01-01T00:00:00Z"), limit: 50 }, { store });
      assert.ok(result.messages.some((row) => row.text === ANCIENT));
    });
  });

  it("excludes a seconds-scale row that is genuinely before the bound", () => {
    withIndex((index, store) => {
      const result = searchMessages(index, { before: bound("2005-01-01T00:00:00Z"), limit: 50 }, { store });
      assert.ok(!result.messages.some((row) => row.text === ANCIENT));
    });
  });

  it("still bounds nanosecond-scale rows correctly", () => {
    withIndex((index, store) => {
      const after = bound("2026-09-05T00:00:00Z");
      const result = searchMessages(index, { after, limit: 50 }, { store });
      assert.ok(result.count > 0);
      assert.ok(result.messages.every((row) => Date.parse(row.date ?? "") >= after * 1000));
      assert.ok(!result.messages.some((row) => row.text === ANCIENT));
    });
  });

  it("keeps a dateless row out of every range", () => {
    withIndex((index, store) => {
      // The fixture carries a message with date IS NULL, so this is not vacuous:
      // an unbounded search returns it, and any bounded one must not.
      const unbounded = searchMessages(index, { limit: 50 }, { store });
      assert.ok(
        unbounded.messages.some((row) => row.id === MESSAGE_IDS.dateless),
        "fixture no longer has a dateless message; this test would be vacuous",
      );

      const wide = searchMessages(
        index,
        { after: bound("1990-01-01T00:00:00Z"), before: bound("2100-01-01T00:00:00Z"), limit: 50 },
        { store },
      );
      assert.ok(!wide.messages.some((row) => row.id === MESSAGE_IDS.dateless));
      assert.ok(wide.messages.every((row) => row.date !== null));
    });
  });
});

describe("scan accounting", () => {
  it("reports exhausted only when every candidate was examined", () => {
    withIndex((index, store) => {
      const all = searchMessages(index, { text: "definitely-not-present" }, { store });
      assert.equal(all.exhausted, true);
      assert.equal(all.scanTruncated, false);

      // Filling the limit is also stopping early — scanTruncated stays false,
      // so it alone cannot answer "was that the whole archive?".
      const capped = searchMessages(index, { limit: 1 }, { store });
      assert.equal(capped.count, 1);
      assert.equal(capped.scanTruncated, false);
      assert.equal(capped.exhausted, false);
    });
  });
});

describe("conversation paging", () => {
  it("hands back a cursor only while older messages remain", () => {
    withIndex((index, store) => {
      const page = getConversation(index, CHAT_IDS.sameSecond, { limit: 2, store });
      assert.equal(page.count, 2);
      assert.notEqual(page.nextCursor, null);

      const whole = getConversation(index, CHAT_IDS.sameSecond, { limit: 50, store });
      assert.equal(whole.count, 3);
      assert.equal(whole.nextCursor, null);
    });
  });

  it("pages through messages sharing one second without repeating or skipping", () => {
    // Regression: the cursor was a whole-second timestamp compared inclusively,
    // so the boundary row came back on every page and its neighbours in the same
    // second were never reached — a pager that could not advance.
    withIndex((index, store) => {
      const seen: number[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 5; page++) {
        const result: ReturnType<typeof getConversation> = getConversation(index, CHAT_IDS.sameSecond, {
          limit: 1,
          cursor: cursor === null ? undefined : decodeCursor(cursor),
          store,
        });
        if (result.count === 0) {
          break;
        }
        seen.push(...result.messages.map((row) => row.id));
        cursor = result.nextCursor;
        if (cursor === null) {
          break;
        }
      }
      assert.deepEqual(
        [...seen].sort((a, b) => a - b),
        [MESSAGE_IDS.sameSecondA, MESSAGE_IDS.sameSecondB, MESSAGE_IDS.sameSecondC],
      );
      assert.equal(new Set(seen).size, seen.length, "a message was returned on two pages");
    });
  });

  it("pages between two messages separated only below a millisecond", () => {
    // The regression an all-whole-seconds fixture cannot catch. These two rows
    // sit in the same millisecond; a cursor serialised through an ISO timestamp
    // truncates to that millisecond, which lands below the newer row and skips
    // the older one entirely. 41,558 of 42,392 messages on the development
    // store carry a sub-millisecond remainder, so this is the normal case.
    withIndex((index, store) => {
      const first = getConversation(index, CHAT_IDS.subMillisecond, { limit: 1, store });
      assert.equal(first.messages[0].id, MESSAGE_IDS.subMsNewer);
      assert.notEqual(first.nextCursor, null);

      const second = getConversation(index, CHAT_IDS.subMillisecond, {
        limit: 1,
        cursor: decodeCursor(first.nextCursor!),
        store,
      });
      assert.equal(second.count, 1);
      assert.equal(second.messages[0].id, MESSAGE_IDS.subMsOlder);
    });
  });

  it("keys the cursor on the raw column, which the displayed date cannot represent", () => {
    // The cursor must be the same key ORDER BY sorts on. The displayed date is
    // scaled to seconds and is lossy above 2^53 — about 128ns here — so two rows
    // the sort separates can scale to one value, and the ROWID tiebreak then
    // drops one of them.
    withIndex((index, store) => {
      const page = getConversation(index, CHAT_IDS.subMillisecond, { limit: 1, store });
      const { rawDate } = decodeCursor(page.nextCursor!);
      assert.equal(typeof rawDate, "bigint");
      assert.ok(rawDate! > BigInt(Number.MAX_SAFE_INTEGER), "fixture dates must exceed 2^53 to be meaningful");
    });
  });

  it("pages between two messages one nanosecond apart", () => {
    // Regression for the scaled-double cursor: these two differ by 1ns, far
    // below the double's granularity, so a cursor built on the scaled value
    // compares them equal and the ROWID tiebreak skips the older one.
    withIndex((index, store) => {
      const seen: number[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const result: ReturnType<typeof getConversation> = getConversation(index, CHAT_IDS.nanosecond, {
          limit: 1,
          cursor: cursor === null ? undefined : decodeCursor(cursor),
          store,
        });
        if (result.count === 0) break;
        seen.push(...result.messages.map((row) => row.id));
        cursor = result.nextCursor;
        if (cursor === null) break;
      }
      assert.ok(seen.includes(MESSAGE_IDS.nanoNewer), "the newer of the nanosecond pair was skipped");
      assert.ok(seen.includes(MESSAGE_IDS.nanoOlder), "the older of the nanosecond pair was skipped");
      assert.equal(new Set(seen).size, seen.length, "a message was returned on two pages");
    });
  });

  it("reaches dateless rows instead of stopping at the first one", () => {
    // NULL dates sort last, so they are the tail of a transcript. A cursor that
    // could not name a dateless row made every row after the first unreachable.
    withIndex((index, store) => {
      const seen: number[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 12; page++) {
        const result: ReturnType<typeof getConversation> = getConversation(index, CHAT_IDS.subMillisecond, {
          limit: 1,
          cursor: cursor === null ? undefined : decodeCursor(cursor),
          store,
        });
        if (result.count === 0) break;
        seen.push(...result.messages.map((row) => row.id));
        cursor = result.nextCursor;
        if (cursor === null) break;
      }
      assert.deepEqual(
        [...seen].sort((a, b) => a - b),
        [
          MESSAGE_IDS.subMsNewer,
          MESSAGE_IDS.subMsOlder,
          MESSAGE_IDS.dateless,
          MESSAGE_IDS.datelessOlder,
        ].sort((a, b) => a - b),
      );
      assert.equal(new Set(seen).size, seen.length, "a message was returned on two pages");
    });
  });

  it("refuses a malformed cursor instead of silently paging from nowhere", () => {
    withIndex((index, store) => {
      void index;
      void store;
      assert.throws(() => decodeCursor("not-a-cursor"), /Malformed cursor/);
      assert.throws(() => decodeCursor("123.4:notanid"), /Malformed cursor/);
      assert.throws(() => decodeCursor("1e9:1"), /Malformed cursor/);
      assert.throws(() => decodeCursor("12.5:1"), /Malformed cursor/);
      assert.throws(() => decodeCursor(" 12:1"), /Malformed cursor/);
      // Wider than int64: caught here rather than surfacing from the bind as
      // "BigInt value is too large to bind", which names nothing useful.
      assert.throws(() => decodeCursor(`${"9".repeat(40)}:1`), /Malformed cursor/);
      assert.throws(() => decodeCursor("810582583294441216:9007199254740993"), /Malformed cursor/);
    });
  });

  it("treats the cursor as exclusive", () => {
    withIndex((index, store) => {
      const first = getConversation(index, CHAT_IDS.sameSecond, { limit: 1, store });
      const next = getConversation(index, CHAT_IDS.sameSecond, {
        limit: 1,
        cursor: decodeCursor(first.nextCursor!),
        store,
      });
      assert.notEqual(next.messages[0].id, first.messages[0].id);
    });
  });
});

describe("chats and handles", () => {
  it("lists chats most recently active first, with participants", () => {
    withIndex((index) => {
      const result = listChats(index, {});
      assert.equal(result.count, 5);
      // The direct chat holds the fixture's newest message, so it sorts first.
      assert.equal(result.chats[0].id, CHAT_IDS.direct);
      assert.equal(result.chats[0].messageCount, 6);
      assert.equal(result.chats[1].id, CHAT_IDS.group);
      assert.equal(result.chats[1].messageCount, 3);
    });
  });

  it("reports an empty display name as absent, not as an empty title", () => {
    withIndex((index) => {
      const direct = listChats(index, {}).chats.find((chat) => chat.id === CHAT_IDS.direct);
      assert.equal(direct?.name, null);
      assert.equal(direct?.isGroup, false);
    });
  });

  it("finds a chat by a participant handle, not only by its own name", () => {
    withIndex((index) => {
      const result = listChats(index, { query: "someone@example.com" });
      assert.equal(result.count, 1);
      assert.equal(result.chats[0].id, CHAT_IDS.group);
    });
  });

  it("lists handles busiest first", () => {
    withIndex((index) => {
      const result = listHandles(index, {});
      assert.equal(result.handles[0].handle, "+32486902758");
      assert.equal(result.handles[0].chatCount, 5);
    });
  });
});

describe("read-only guarantees", () => {
  it("treats the whole Messages directory as live, attachments included", () => {
    const root = messagesRootForHome("/Users/tester");
    assert.equal(isInsideLiveMessagesStore(join(root, "chat.db"), "/Users/tester"), true);
    assert.equal(
      isInsideLiveMessagesStore(join(root, "Attachments", "aa", "photo.png"), "/Users/tester"),
      true,
    );
    assert.equal(isInsideLiveMessagesStore("/tmp/elsewhere/chat.db", "/Users/tester"), false);
  });

  it("refuses to let SQLite open the live store directly", () => {
    // A home of its own: the real ~/Library/Messages may not exist, or may exist but be
    // unreadable without Full Disk Access, as in a deploy started from the menu-bar app.
    const home = mkdtempSync(join(tmpdir(), "applemailmcp-home-"));
    try {
      const live = join(messagesRootForHome(home), "chat.db");
      mkdirSync(dirname(live), { recursive: true });
      new DatabaseSync(live).close();
      assert.throws(
        () => openIndex(live, home, { isLive: () => true, label: "Messages" }),
        /Refusing to let SQLite open the live Messages store/,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects a write through the read-only index", () => {
    withIndex((index) => {
      assert.throws(() => index.all(`DELETE FROM message`), /only SELECT statements/);
      assert.throws(() => index.all(`UPDATE message SET text = 'x'`), /only SELECT statements/);
    });
  });

  it("names a missing table instead of guessing column meanings", () => {
    const bare = createMessagesFixture();
    try {
      const db = new DatabaseSync(bare.dbPath);
      db.exec(`DROP TABLE message_attachment_join`);
      db.close();
      assert.throws(
        () => openMessagesSession({ dbPath: bare.dbPath }),
        /missing tables message_attachment_join/,
      );
    } finally {
      rmSync(bare.dir, { recursive: true, force: true });
    }
  });
});
