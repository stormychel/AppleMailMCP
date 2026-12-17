//
//  beeper.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 17/12/2026.
//

import assert from "node:assert/strict";
import { chmodSync, copyFileSync, linkSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { decodeCursor, ftsPhrase, getConversation, listChats, networkOf, searchMessages } from "../src/beeper/beeper.ts";
import { openBeeperSession, type BeeperSession } from "../src/beeper/session.ts";
import { beeperRootForHome, BEEPER_DB_ENV, findBeeperStore, isInsideLiveBeeperStore } from "../src/beeper/store.ts";
import {
  CHAT_IDS,
  createBeeperFixture,
  EXCLUDED_WORD,
  INDEXED_WORD,
  PENDING_WORD,
  T0,
} from "./beeper-fixture.ts";

const fixture = createBeeperFixture();

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

function withSession<T>(fn: (session: BeeperSession) => T, dbPath = fixture.dbPath): T {
  const session = openBeeperSession({ dbPath });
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

describe("schema check", () => {
  it("accepts the verified layout", () => {
    withSession(() => undefined);
  });

  it("names a missing column", () => {
    const path = drifted("drift-column.db", `ALTER TABLE participants DROP COLUMN has_exited`);
    assert.throws(() => openBeeperSession({ dbPath: path }), /Unknown Beeper schema: missing participants\.has_exited/);
  });

  it("names a missing table", () => {
    const path = drifted("drift-table.db", `DROP TABLE mx_room_messages_fts_pending`);
    assert.throws(() => openBeeperSession({ dbPath: path }), /missing tables mx_room_messages_fts_pending/);
  });
});

describe("networkOf", () => {
  it("reads the network off the account id", () => {
    assert.equal(networkOf("linkedin.ACoAAH"), "linkedin");
    assert.equal(networkOf("twitter.123"), "twitter");
    assert.equal(networkOf("hungryserv"), "beeper");
    assert.equal(networkOf("$other"), "other");
    assert.equal(networkOf(null), null);
  });
});

describe("listChats", () => {
  it("lists chats newest first, leaving out labels and spaces", () => {
    const result = withSession((s) => listChats(s.index));
    assert.deepEqual(result.chats.map((c) => c.id), [CHAT_IDS.team, CHAT_IDS.dm, CHAT_IDS.tweet]);
  });

  it("names an untitled DM after the other participant, and a titled chat by its title", () => {
    const chats = withSession((s) => listChats(s.index).chats);
    const dm = chats.find((c) => c.id === CHAT_IDS.dm)!;
    assert.equal(dm.title, null);
    assert.equal(dm.name, "Alice Example");
    assert.equal(dm.network, "linkedin");
    assert.equal(dm.unreadCount, 2);
    const tweet = chats.find((c) => c.id === CHAT_IDS.tweet)!;
    assert.equal(tweet.name, "xhandle", "an empty full_name falls back to the nickname");
    assert.equal(tweet.lowPriority, true);
    const team = chats.find((c) => c.id === CHAT_IDS.team)!;
    assert.equal(team.name, "Team");
    assert.equal(team.network, "beeper");
    assert.equal(team.markedUnread, true);
    // Self, the network bot and someone who left are not participants worth naming.
    assert.deepEqual(team.participants, ["Bob Builder"]);
  });

  it("filters by network and by participant name", () => {
    withSession((s) => {
      assert.deepEqual(listChats(s.index, { network: "LinkedIn" }).chats.map((c) => c.id), [CHAT_IDS.dm]);
      assert.deepEqual(listChats(s.index, { network: "beeper" }).chats.map((c) => c.id), [CHAT_IDS.team]);
      assert.deepEqual(listChats(s.index, { query: "alice" }).chats.map((c) => c.id), [CHAT_IDS.dm]);
      assert.deepEqual(listChats(s.index, { query: "team" }).chats.map((c) => c.id), [CHAT_IDS.team]);
      const none = listChats(s.index, { query: "nobody" });
      assert.equal(none.count, 0);
      assert.match(none.note, /not found locally/);
    });
  });
});

describe("searchMessages", () => {
  it("finds indexed text through FTS, newest first, and never a reaction, hidden or deleted row", () => {
    const result = withSession((s) => searchMessages(s.index, { text: INDEXED_WORD }));
    assert.deepEqual(result.messages.map((m) => m.id), ["$t1", "$dm1"]);
    assert.equal(result.messages[0].chatName, "Team");
    assert.equal(result.messages[1].chatName, "Alice Example");
    assert.equal(withSession((s) => searchMessages(s.index, { text: EXCLUDED_WORD })).count, 0);
  });

  it("matches the last word as a prefix", () => {
    const result = withSession((s) => searchMessages(s.index, { text: "invo" }));
    assert.deepEqual(result.messages.map((m) => m.id), ["$t1", "$dm1"]);
  });

  it("finds a message Beeper has not indexed yet through the pending list", () => {
    const result = withSession((s) => searchMessages(s.index, { text: PENDING_WORD }));
    assert.deepEqual(result.messages.map((m) => m.id), ["$dm7"]);
  });

  it("keeps FTS5 syntax in the query inert", () => {
    withSession((s) => {
      for (const text of [`"`, `invoice AND`, `NEAR(a b)`, `text_content: x`, `*`, `-x`]) {
        assert.doesNotThrow(() => searchMessages(s.index, { text }), text);
      }
    });
    assert.equal(ftsPhrase(`say "hi"`), `"say ""hi""" *`);
    assert.equal(ftsPhrase("!!"), null);
  });

  it("filters by chat, network, direction and date", () => {
    withSession((s) => {
      assert.deepEqual(searchMessages(s.index, { fromMe: true }).messages.map((m) => m.id), ["$dm2"]);
      assert.deepEqual(searchMessages(s.index, { network: "twitter" }).messages.map((m) => m.id), ["$x1"]);
      assert.deepEqual(
        searchMessages(s.index, { chatId: CHAT_IDS.team, text: INDEXED_WORD }).messages.map((m) => m.id),
        ["$t1"],
      );
      const before = searchMessages(s.index, { before: Math.floor(T0 / 1000) });
      assert.deepEqual(before.messages.map((m) => m.id), ["$dm1", "$x1"]);
      const afterT = searchMessages(s.index, { after: Math.floor(T0 / 1000) + 600 });
      assert.deepEqual(afterT.messages.map((m) => m.id), ["$t3", "$t2", "$t1"]);
    });
  });
});

describe("getConversation", () => {
  it("returns visible messages oldest first with sender, reply, edit and attachment details", () => {
    const result = withSession((s) => getConversation(s.index, CHAT_IDS.dm));
    assert.deepEqual(result.messages.map((m) => m.id), ["$dm1", "$dm2", "$dm6", "$dm7"]);
    const [first, reply, image] = result.messages;
    assert.equal(first.sender, "Alice Example");
    assert.equal(reply.sender, "me");
    assert.equal(reply.fromMe, true);
    assert.equal(reply.replyTo, "$dm1");
    assert.equal(reply.edited, true);
    assert.equal(image.type, "IMAGE");
    assert.deepEqual(image.attachments, [{ name: "scan.jpg", mimeType: "image/jpeg" }]);
    assert.equal(result.chat.name, "Alice Example");
    assert.equal(result.nextCursor, null);
  });

  it("falls back to the sender id for a sender not among the participants", () => {
    const result = withSession((s) => getConversation(s.index, CHAT_IDS.team));
    assert.equal(result.messages.at(-1)!.sender, "@stranger:beeper.local");
  });

  it("pages backwards with the cursor, without gaps or repeats", () => {
    withSession((s) => {
      const first = getConversation(s.index, CHAT_IDS.dm, { limit: 3 });
      assert.deepEqual(first.messages.map((m) => m.id), ["$dm2", "$dm6", "$dm7"]);
      assert.ok(first.nextCursor);
      const second = getConversation(s.index, CHAT_IDS.dm, { limit: 3, cursor: decodeCursor(first.nextCursor!) });
      assert.deepEqual(second.messages.map((m) => m.id), ["$dm1"]);
      assert.equal(second.nextCursor, null);
    });
  });

  it("says when a chat is not there, and rejects a malformed cursor", () => {
    withSession((s) => {
      assert.throws(() => getConversation(s.index, "!nope:beeper.local"), /not found locally/);
    });
    assert.throws(() => decodeCursor("abc"), /Malformed cursor/);
  });
});

describe("account.db is never touched", () => {
  /** A fake home holding a Beeper folder: the fixture as index.db, and an unreadable account.db. */
  function fakeHome(name: string): { home: string; root: string; account: string } {
    const home = join(fixture.dir, name);
    const root = beeperRootForHome(home);
    mkdirSync(root, { recursive: true });
    copyFileSync(fixture.dbPath, join(root, "index.db"));
    const account = join(root, "account.db");
    writeFileSync(account, "not a database: if anything reads this, it fails");
    chmodSync(account, 0o000);
    return { home, root, account };
  }

  it("snapshots index.db alone and leaves the live folder unchanged", () => {
    const { home, root, account } = fakeHome("home-snapshot");
    try {
      const before = readdirSync(root).sort();
      const session = openBeeperSession({ home, env: {} });
      try {
        assert.ok(session.index.openedViaSnapshot, "the live folder must be snapshotted, not opened");
        assert.deepEqual(readdirSync(session.index.snapshotDir!).filter((f) => !f.startsWith("index.db")), []);
        assert.equal(listChats(session.index).count, 3);
      } finally {
        session.close();
      }
      assert.deepEqual(readdirSync(root).sort(), before);
    } finally {
      chmodSync(account, 0o600);
    }
  });

  it("refuses account.db by name and through a hardlink", () => {
    const { home, root, account } = fakeHome("home-refuse");
    try {
      assert.throws(() => openBeeperSession({ dbPath: account, home }), /account\.db holds Beeper's crypto keys/);
      const elsewhere = join(fixture.dir, "renamed.db");
      linkSync(account, elsewhere);
      assert.throws(() => openBeeperSession({ dbPath: elsewhere, home }), /account\.db holds Beeper's crypto keys/);
      // A copy of index.db outside the folder is not live, and opens in place.
      assert.equal(isInsideLiveBeeperStore(fixture.dbPath, home), false);
      assert.equal(isInsideLiveBeeperStore(join(root, "index.db"), home), true);
    } finally {
      chmodSync(account, 0o600);
    }
  });

  it("takes the store path from APPLEBEEPER_DB", () => {
    assert.equal(findBeeperStore(join(fixture.dir, "no-home"), { [BEEPER_DB_ENV]: fixture.dbPath }).dbPath, fixture.dbPath);
    assert.throws(() => findBeeperStore(join(fixture.dir, "no-home"), {}), /Beeper store not found/);
  });
});
