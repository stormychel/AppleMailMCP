//
//  mail-write.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MAX_TRASH_IDS,
  MOVE_SCRIPT,
  moveMessage,
  resolveWriteTarget,
  SET_FLAG_COLOR_SCRIPT,
  SET_STATUS_SCRIPT,
  setFlag,
  setFlagColor,
  setJunk,
  setRead,
  TRASH_MAILBOXES_SCRIPT,
  trashMessages,
  writeEnabled,
} from "../src/mail-write.ts";
import { createMailServer } from "../src/server.ts";
import { openSession } from "../src/session.ts";
import { createFixtureIndex } from "./fixture.ts";

const fixture = createFixtureIndex();
const scratch = mkdtempSync(join(tmpdir(), "applemailmcp-mailwrite-"));
const open = () => openSession({ indexPath: fixture.indexPath });

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

function stub(name: string, reply: { stdout?: string; stderr?: string; status?: number }) {
  const path = join(scratch, `${name}.sh`);
  const argLog = join(scratch, `${name}.args`);
  writeFileSync(
    path,
    `#!/bin/sh\ncat > /dev/null\nif [ "$1" = "-" ]; then shift; fi\n: > "${argLog}"\n` +
      `for a in "$@"; do printf '%s\\n' "$a" >> "${argLog}"; done\n` +
      `printf '%s' '${reply.stdout ?? ""}'\nprintf '%s' '${reply.stderr ?? ""}' >&2\nexit ${reply.status ?? 0}\n`,
  );
  chmodSync(path, 0o755);
  return { path, args: () => readFileSync(argLog, "utf8").split("\n").slice(0, -1) };
}

function withIndex<T>(fn: (index: ReturnType<typeof open>["index"]) => T): T {
  const session = open();
  try {
    return fn(session.index);
  } finally {
    session.close();
  }
}

describe("mail write gate (#23)", () => {
  it("is off unless explicitly enabled", () => {
    assert.equal(writeEnabled({}), false);
    assert.equal(writeEnabled({ APPLEMAIL_ENABLE_WRITE: "" }), false);
    assert.equal(writeEnabled({ APPLEMAIL_ENABLE_WRITE: "0" }), false);
    assert.equal(writeEnabled({ APPLEMAIL_ENABLE_WRITE: "1" }), true);
    assert.equal(writeEnabled({ APPLEMAIL_ENABLE_WRITE: "true" }), true);
    // Another server's switch does not open this one.
    assert.equal(writeEnabled({ APPLECAL_ENABLE_WRITE: "1", APPLEREM_ENABLE_WRITE: "1" }), false);
  });

  async function tools(enableWrite: boolean) {
    const server = createMailServer(open, { enableWrite });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mailwrite-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    return { client, list: (await client.listTools()).tools };
  }

  it("registers no write tool when off", async () => {
    const { client, list } = await tools(false);
    try {
      assert.deepEqual(list.map((t) => t.name).sort(), [
        "get_message",
        "get_thread",
        "list_accounts",
        "list_mailboxes",
        "search_mail",
      ]);
    } finally {
      await client.close();
    }
  });

  it("frames write results as untrusted, since they echo the sender's Message-ID (#39)", async () => {
    const { client } = await tools(true);
    try {
      for (const [name, args] of [
        ["flag_message", { id: 10, flagged: true, dryRun: true }],
        ["mark_read", { id: 10, read: true, dryRun: true }],
        ["move_to_mailbox", { id: 10, mailbox: "imap://AAA-111/Sent%20Messages", dryRun: true }],
        ["flag_message", { id: 10, flagged: true, color: "green", dryRun: true }],
        ["mark_junk", { id: 10, junk: true, dryRun: true }],
        ["move_to_trash", { ids: [10], dryRun: true }],
      ] as const) {
        const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
        assert.equal(Object.keys(JSON.parse(result.content[0].text))[0], "untrusted", name);
      }
    } finally {
      await client.close();
    }
  });

  it("frames compose_draft results and errors as untrusted, since they can carry copied email text (#39)", async () => {
    const server = createMailServer(open, { enableWrite: false, enableCompose: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "compose-untrusted", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      for (const args of [
        { to: ["a@example.com"], subject: "Hi", body: "text", dryRun: true },
        { to: ["not an address"], dryRun: true },
      ]) {
        const result = (await client.callTool({ name: "compose_draft", arguments: args })) as { content: { text: string }[] };
        assert.equal(Object.keys(JSON.parse(result.content[0].text))[0], "untrusted", JSON.stringify(args));
      }
    } finally {
      await client.close();
    }
  });

  it("registers flag_message, mark_read, move_to_mailbox and move_to_trash when on, annotated as writes", async () => {
    const { client, list } = await tools(true);
    try {
      for (const name of ["move_to_mailbox", "move_to_trash"]) {
        const move = list.find((t) => t.name === name);
        assert.ok(move, `${name} missing with the gate on`);
        // Repeating a move is not a no-op: the id it was given stops existing.
        assert.equal(move.annotations?.readOnlyHint, false);
        assert.equal(move.annotations?.idempotentHint, false);
        // A move to the Trash is recoverable; nothing is ever deleted outright.
        assert.equal(move.annotations?.destructiveHint, false);
      }
      for (const name of ["flag_message", "mark_read"]) {
        const tool = list.find((t) => t.name === name);
        assert.ok(tool, `${name} missing with the gate on`);
        assert.equal(tool.annotations?.readOnlyHint, false);
        assert.equal(tool.annotations?.destructiveHint, false);
      }
    } finally {
      await client.close();
    }
  });
});

describe("resolveWriteTarget", () => {
  it("resolves the mailbox and the Message-ID header, without its angle brackets", () => {
    const target = withIndex((index) => resolveWriteTarget(index, 10));
    assert.deepEqual(target, {
      ref: { accountId: "AAA-111", mailbox: "INBOX", id: 10 },
      messageIdHeader: "alerts-10@apple.com",
    });
  });

  it("refuses a message with no Message-ID to check against", () => {
    assert.throws(() => withIndex((index) => resolveWriteTarget(index, 11)), /no Message-ID header/);
  });

  it("refuses a deleted message and an unknown id", () => {
    assert.throws(() => withIndex((index) => resolveWriteTarget(index, 12)), /is deleted/);
    assert.throws(() => withIndex((index) => resolveWriteTarget(index, 999)), /not found locally/);
  });

  it("refuses when the index has no message_global_data table at all", () => {
    const bare = createFixtureIndex();
    const db = new DatabaseSync(bare.indexPath);
    db.exec("DROP TABLE message_global_data");
    db.close();
    try {
      const session = openSession({ indexPath: bare.indexPath });
      try {
        assert.throws(() => resolveWriteTarget(session.index, 10), /no message_global_data table/);
      } finally {
        session.close();
      }
    } finally {
      rmSync(bare.dir, { recursive: true, force: true });
    }
  });
});

describe("flag and unflag on the CLI", () => {
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ["src/cli.ts", ...args, "--index", fixture.indexPath], {
      encoding: "utf8",
      cwd: join(import.meta.dirname, ".."),
      env: { ...process.env, APPLEMAIL_ENABLE_WRITE: "" },
    });

  it("refuses without the switch, and says how to enable it", () => {
    for (const command of ["flag", "unflag", "mark-read", "mark-unread", "mark-junk", "mark-not-junk", "move"]) {
      const ran = cli(command, "--id", "10", "--dest", "imap://AAA-111/Sent%20Messages");
      assert.equal(ran.status, 1);
      assert.match(ran.stderr, /writing is disabled\. Set APPLEMAIL_ENABLE_WRITE=1/);
    }
  });

  it("allows a dry run without the switch, and never contacts Mail", () => {
    const ran = cli("unflag", "--id", "10", "--dry-run");
    assert.equal(ran.status, 0, ran.stderr);
    const result = JSON.parse(ran.stdout);
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.arguments, ["AAA-111", "INBOX", "10", "alerts-10@apple.com", "0", "flagged"]);
  });

  it("requires a destination for move", () => {
    const ran = cli("move", "--id", "10", "--dry-run");
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /--dest is required for move/);
  });

  it("takes a flag colour for flag only, and only a known one (#64)", () => {
    const ran = cli("flag", "--id", "10", "--color", "green", "--dry-run");
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout).arguments, ["AAA-111", "INBOX", "10", "alerts-10@apple.com", "3"]);
    const unknown = cli("flag", "--id", "10", "--color", "pink", "--dry-run");
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /--color must be one of red, orange/);
    for (const command of ["unflag", "move", "trash", "search"]) {
      const elsewhere = cli(command, "--id", "10", "--color", "red", "--dry-run");
      assert.equal(elsewhere.status, 1, command);
      assert.match(elsewhere.stderr, /--color only applies to flag/, command);
    }
  });

  it("marks junk on a dry run without the switch", () => {
    const ran = cli("mark-junk", "--id", "10", "--dry-run");
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout).arguments, ["AAA-111", "INBOX", "10", "alerts-10@apple.com", "1", "junk"]);
  });

  it("requires an id", () => {
    const ran = cli("flag", "--dry-run");
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /--id is required for flag/);
  });
});

describe("setFlag, through a stub osascript", () => {
  it("sends the locate triple, the expected Message-ID and the wanted flag as argv", () => {
    const s = stub("flag", { stdout: "false\u001ftrue" });
    const result = withIndex((index) => setFlag(index, 10, true, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.deepEqual(s.args(), ["AAA-111", "INBOX", "10", "alerts-10@apple.com", "1", "flagged"]);
    assert.deepEqual(result, { id: 10, dryRun: false, flagged: true, changed: true, note: "Flagged in Mail.app." });
  });

  it("reports the flag Mail holds, and says when nothing had to change", () => {
    const s = stub("noop", { stdout: "false\u001ffalse" });
    const result = withIndex((index) => setFlag(index, 10, false, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(result.changed, false);
    assert.equal(result.note, "Already unflagged; nothing changed.");
    assert.equal(s.args()[4], "0");
  });

  it("explains a Message-ID mismatch as a stale id, with nothing changed", () => {
    const s = stub("mismatch", { stderr: "execution error: Message-ID mismatch for id 10 (-2700)", status: 1 });
    assert.throws(
      () => withIndex((index) => setFlag(index, 10, true, { osascriptPath: s.path, isMailRunning: () => true })),
      /index may have been rebuilt.*Nothing was changed/,
    );
  });

  for (const [label, stdout] of [
    ["an empty answer", ""],
    ["one field", "true"],
    ["three fields", "false\u001ftrue\u001ftrue"],
    ["something other than true or false", "false\u001fmaybe"],
  ] as const) {
    it(`fails on ${label} instead of reporting a flag it never saw`, () => {
      const s = stub(`shape-${label.replace(/\W+/g, "-")}`, { stdout });
      assert.throws(
        () => withIndex((index) => setFlag(index, 10, true, { osascriptPath: s.path, isMailRunning: () => true })),
        /unexpected answer.*flagged status is unknown.*check the message in Mail before retrying/,
      );
    });
  }

  it("marks read and unread through the same checked script", () => {
    const s = stub("read", { stdout: "false\u001ftrue" });
    const result = withIndex((index) => setRead(index, 10, true, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.deepEqual(s.args(), ["AAA-111", "INBOX", "10", "alerts-10@apple.com", "1", "read"]);
    assert.deepEqual(result, { id: 10, dryRun: false, read: true, changed: true, note: "Marked read in Mail.app." });
    const noop = stub("unread-noop", { stdout: "false\u001ffalse" });
    const unread = withIndex((index) => setRead(index, 10, false, { osascriptPath: noop.path, isMailRunning: () => true }));
    assert.equal(unread.note, "Already unread; nothing changed.");
    assert.equal(unread.read, false);
  });

  it("refuses to mark read a message it cannot verify, as for flags", () => {
    assert.throws(() => withIndex((index) => setRead(index, 11, true, { dryRun: true })), /no Message-ID header/);
  });

  it("does not run osascript at all on a dry run", () => {
    const result = withIndex((index) => setFlag(index, 10, true, { dryRun: true, osascriptPath: "/nonexistent" }));
    assert.equal(result.dryRun, true);
    assert.equal(result.changed, null);
    assert.deepEqual(result.arguments, ["AAA-111", "INBOX", "10", "alerts-10@apple.com", "1", "flagged"]);
  });

  it("flags through the MCP tool when the gate is on", async () => {
    const s = stub("mcp", { stdout: "false\u001ftrue" });
    const server = createMailServer(open, { enableWrite: true, osascriptPath: s.path, isMailRunning: () => true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mailwrite-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const result = (await client.callTool({ name: "flag_message", arguments: { id: 10, flagged: true } })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      assert.notEqual(result.isError, true);
      assert.equal(JSON.parse(result.content[0].text).flagged, true);
    } finally {
      await client.close();
    }
  });
});

describe("flag colours (#64)", () => {
  it("sends the colour as Mail's flag index and reports what it was and is", () => {
    const s = stub("colour", { stdout: "-1\u001f2" });
    const result = withIndex((index) => setFlagColor(index, 10, "yellow", { osascriptPath: s.path, isMailRunning: () => true }));
    assert.deepEqual(s.args(), ["AAA-111", "INBOX", "10", "alerts-10@apple.com", "2"]);
    assert.deepEqual(result, {
      id: 10,
      dryRun: false,
      flagged: true,
      color: "yellow",
      changed: true,
      note: "Was unflagged; now flagged yellow in Mail.app.",
    });
  });

  it("names the colour it replaced, which is how to undo it", () => {
    const s = stub("colour-swap", { stdout: "0\u001f4" });
    const result = withIndex((index) => setFlagColor(index, 10, "blue", { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(result.note, "Was flagged red; now flagged blue in Mail.app.");
  });

  it("clears the flag with null, as index -1", () => {
    const s = stub("colour-clear", { stdout: "6\u001f-1" });
    const result = withIndex((index) => setFlagColor(index, 10, null, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(s.args()[4], "-1");
    assert.equal(result.flagged, false);
    assert.equal(result.color, null);
  });

  it("refuses an unknown colour before contacting Mail", () => {
    assert.throws(
      () => withIndex((index) => setFlagColor(index, 10, "pink" as never, { osascriptPath: "/nonexistent" })),
      /Unknown flag colour "pink"/,
    );
  });

  for (const stdout of ["", "2", "2\u001f7", "2\u001fyellow", "-2\u001f1", "1\u001f2\u001f3"]) {
    it(`fails on ${JSON.stringify(stdout)} instead of reporting a colour it never saw`, () => {
      const s = stub(`colour-odd-${stdout.length}-${stdout.replace(/\W/g, "")}`, { stdout });
      assert.throws(
        () => withIndex((index) => setFlagColor(index, 10, "red", { osascriptPath: s.path, isMailRunning: () => true })),
        /unexpected answer.*flag is unknown/,
      );
    });
  }

  it("checks the Message-ID before the write, in the same script", () => {
    const check = SET_FLAG_COLOR_SCRIPT.indexOf("Message-ID mismatch");
    const write = SET_FLAG_COLOR_SCRIPT.indexOf("set flag index of theMessage");
    assert.ok(check > 0 && write > check);
    const tells = SET_FLAG_COLOR_SCRIPT.match(/tell application "Mail"/g) ?? [];
    const guarded = SET_FLAG_COLOR_SCRIPT.match(/my requireMail\(\)\n\s+tell application "Mail"/g) ?? [];
    assert.equal(guarded.length, tells.length);
  });

  it("flags with a colour through flag_message, and refuses a colour when unflagging", async () => {
    const s = stub("colour-mcp", { stdout: "-1\u001f3" });
    const server = createMailServer(open, { enableWrite: true, osascriptPath: s.path, isMailRunning: () => true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mailwrite-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      type Reply = { isError?: boolean; content: { text: string }[] };
      const ok = (await client.callTool({ name: "flag_message", arguments: { id: 10, flagged: true, color: "green" } })) as Reply;
      assert.notEqual(ok.isError, true);
      assert.equal(JSON.parse(ok.content[0].text).color, "green");
      const bad = (await client.callTool({ name: "flag_message", arguments: { id: 10, flagged: false, color: "green" } })) as Reply;
      assert.equal(bad.isError, true);
      assert.match(bad.content[0].text, /color only applies when flagging/);
    } finally {
      await client.close();
    }
  });
});

describe("junk status (#64)", () => {
  it("marks junk through the same checked script as flags", () => {
    const s = stub("junk", { stdout: "false\u001ftrue" });
    const result = withIndex((index) => setJunk(index, 10, true, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.deepEqual(s.args(), ["AAA-111", "INBOX", "10", "alerts-10@apple.com", "1", "junk"]);
    assert.deepEqual(result, { id: 10, dryRun: false, junk: true, changed: true, note: "Marked junk in Mail.app." });
  });

  it("reports an unreadable status afterwards as unknown, not as a failure or a success", () => {
    const s = stub("junk-unknown", { stdout: "false\u001funknown" });
    const result = withIndex((index) => setJunk(index, 10, true, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(result.junk, null);
    assert.equal(result.changed, null);
    assert.match(result.note, /whether it changed is unknown.*search for it before retrying/);
  });

  it("accepts unknown only for junk", () => {
    const s = stub("flag-unknown", { stdout: "false\u001funknown" });
    assert.throws(
      () => withIndex((index) => setFlag(index, 10, true, { osascriptPath: s.path, isMailRunning: () => true })),
      /unexpected answer/,
    );
  });

  it("says a junk write that errored may have happened", () => {
    const s = stub("junk-error", { stderr: "execution error: Junk outcome unknown: AppleEvent timed out. (-2700)", status: 1 });
    assert.throws(
      () => withIndex((index) => setJunk(index, 10, true, { osascriptPath: s.path, isMailRunning: () => true })),
      /may or may not have changed\. Check the message in Mail before retrying/,
    );
  });

  it("fences the junk write and its read-back inside the script", () => {
    assert.match(SET_STATUS_SCRIPT, /on error junkError\s+error "Junk outcome unknown: "/);
    assert.match(SET_STATUS_SCRIPT, /set nowSet to junk mail status of theMessage\s+on error\s+set nowSet to "unknown"/);
  });

  it("is a gated tool, annotated as a reversible write", async () => {
    const server = createMailServer(open, { enableWrite: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mailwrite-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "mark_junk");
      assert.ok(tool);
      assert.equal(tool.annotations?.readOnlyHint, false);
      assert.equal(tool.annotations?.destructiveHint, false);
    } finally {
      await client.close();
    }
  });
});

describe("writes when Mail is not running (#24)", () => {
  it("refuses a flag, a read change and a move before running anything", () => {
    const s = stub("write-notrunning", { stdout: "false\u001ftrue" });
    const options = { osascriptPath: s.path, isMailRunning: () => false, env: {} };
    const expected = /Mail\.app is not running.*APPLEMAIL_LAUNCH=1/;
    assert.throws(() => withIndex((index) => setFlag(index, 10, true, options)), expected);
    assert.throws(() => withIndex((index) => setRead(index, 10, true, options)), expected);
    assert.throws(
      () => withIndex((index) => moveMessage(index, 10, "imap://AAA-111/Sent%20Messages", options)),
      expected,
    );
    assert.throws(() => s.args(), /ENOENT/);
  });

  it("still allows a dry run, which never needs Mail", () => {
    const result = withIndex((index) =>
      setFlag(index, 10, true, { dryRun: true, isMailRunning: () => false, env: {} }),
    );
    assert.equal(result.dryRun, true);
  });
});

describe("moveMessage", () => {
  const SENT = "imap://AAA-111/Sent%20Messages";
  const OTHER_IMAP = "imap://CCC-333/Archive";
  const ON_MY_MAC = "local://BBB-222/Outbox";

  it("resolves both ends and passes the destination account and name as argv", () => {
    const result = withIndex((index) => moveMessage(index, 10, SENT, { dryRun: true, settleSeconds: 7 }));
    assert.equal(result.from, "imap://AAA-111/INBOX");
    assert.equal(result.to, SENT);
    assert.equal(result.crossAccount, false);
    assert.equal(result.sourceRemains, null);
    assert.deepEqual(result.arguments, [
      "AAA-111",
      "INBOX",
      "10",
      "alerts-10@apple.com",
      "AAA-111",
      "Sent Messages",
      "7",
    ]);
  });

  it("refuses the mailbox the message is already in", () => {
    assert.throws(
      () => withIndex((index) => moveMessage(index, 10, "imap://AAA-111/INBOX", { dryRun: true })),
      /already in imap:\/\/AAA-111\/INBOX/,
    );
  });

  it("refuses another account, On My Mac included, unless it is asked for (#66)", () => {
    for (const url of [OTHER_IMAP, ON_MY_MAC]) {
      assert.throws(
        () => withIndex((index) => moveMessage(index, 10, url, { dryRun: true })),
        /Moving between accounts is refused unless it is asked for.*allowCrossAccount/s,
        url,
      );
      // And the refusal is what allowCrossAccount: false means, not merely its default.
      assert.throws(
        () => withIndex((index) => moveMessage(index, 10, url, { dryRun: true, allowCrossAccount: false })),
        /refused unless it is asked for/,
        url,
      );
    }
  });

  it("takes only a url exactly as list_mailboxes gives it", () => {
    for (const loose of ["Sent Messages", "imap://AAA-111/Sent Messages", "imap://aaa-111/Sent%20Messages"]) {
      assert.throws(
        () => withIndex((index) => moveMessage(index, 10, loose, { dryRun: true })),
        /No mailbox with url/,
        `${loose} was accepted`,
      );
    }
  });

  it("refuses a message it cannot verify, as the other writes do", () => {
    assert.throws(() => withIndex((index) => moveMessage(index, 11, SENT, { dryRun: true })), /no Message-ID header/);
  });

  it("returns the message's new id, since the old one stops working", () => {
    const s = stub("move", { stdout: "12345\u001fgone" });
    const result = withIndex((index) => moveMessage(index, 10, SENT, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(result.newId, 12345);
    assert.equal(result.sourceRemains, false);
    assert.match(result.note, /id is now 12345; 10 no longer refers to it\. Move 12345 back to undo/);
    assert.equal(s.args()[5], "Sent Messages");
  });

  it("reports a move whose copy has not arrived yet without claiming a new id", () => {
    const s = stub("move-slow", { stdout: "moved\u001fgone" });
    const result = withIndex((index) => moveMessage(index, 10, SENT, { osascriptPath: s.path, isMailRunning: () => true, settleSeconds: 3 }));
    assert.equal(result.newId, null);
    assert.match(result.note, /not appeared in the destination after 3s.*rather than moving it again/);
  });

  it("fails on any other answer instead of guessing whether it moved", () => {
    // Including a known move with an unknown second field: the shape is the
    // contract, so a half-understood answer is not read as a clean move.
    for (const stdout of [
      "",
      "12a",
      "moved twice",
      "12345",
      "12345\u001f",
      "12345\u001fvanished",
      // A third field is a script this code does not know, however well the
      // first two read.
      "12345\u001fgone\u001fextra",
    ]) {
      const s = stub(`move-odd-${stdout.length}-${stdout.replace(/\W/g, "")}`, { stdout });
      assert.throws(
        () => withIndex((index) => moveMessage(index, 10, SENT, { osascriptPath: s.path, isMailRunning: () => true })),
        /unexpected answer.*unknown whether message 10 moved/,
      );
    }
  });

  it("says a move that errored may have happened, so it is not blindly retried", () => {
    const s = stub("move-unknown", {
      stderr: "execution error: Move outcome unknown: Mail got an error: AppleEvent timed out. (-2700)",
      status: 1,
    });
    assert.throws(
      () => withIndex((index) => moveMessage(index, 10, SENT, { osascriptPath: s.path, isMailRunning: () => true })),
      /may or may not have moved\. Search for it before retrying/,
    );
  });

  it("waits at least one second, however small the settle time asked for", () => {
    for (const settleSeconds of [0, -5, 0.4]) {
      const result = withIndex((index) => moveMessage(index, 10, SENT, { dryRun: true, settleSeconds }));
      assert.equal(result.arguments?.[6], "1", `settleSeconds ${settleSeconds}`);
    }
    for (const settleSeconds of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = withIndex((index) => moveMessage(index, 10, SENT, { dryRun: true, settleSeconds }));
      assert.equal(result.arguments?.[6], "20", `settleSeconds ${settleSeconds}`);
    }
  });

  it("guards the move and the wait separately inside the script", () => {
    // The stub never runs AppleScript, so this is the one place the script's
    // own structure is pinned: an error from the move must be labelled, and
    // an error while waiting must still report the move as done.
    assert.match(MOVE_SCRIPT, /on error moveError\s+error "Move outcome unknown: "/);
    assert.match(MOVE_SCRIPT, /on error\s+-- The move call returned[^\n]*\n\s+set newId to "moved"/);
    // And every check that must fail plainly sits before the first try, so a
    // mismatch or a missing mailbox can never be reported as a move.
    const firstTry = MOVE_SCRIPT.indexOf("\n    try\n");
    assert.ok(firstTry > 0, "no try block found");
    for (const preMove of ["Message-ID mismatch", "set destinationMailbox to", "set existingIds to"]) {
      const at = MOVE_SCRIPT.indexOf(preMove);
      assert.ok(at > 0 && at < firstTry, `${preMove} is not before the first try`);
    }
  });

  it("explains a Message-ID mismatch as a stale id, with nothing moved", () => {
    const s = stub("move-mismatch", { stderr: "execution error: Message-ID mismatch for id 10 (-2700)", status: 1 });
    assert.throws(
      () => withIndex((index) => moveMessage(index, 10, SENT, { osascriptPath: s.path, isMailRunning: () => true })),
      /index may have been rebuilt.*Nothing was changed/,
    );
  });

  it("reports a move whose source copy is still there, rather than a clean move", () => {
    const s = stub("move-remains", { stdout: "12345\u001fremains" });
    const result = withIndex((index) => moveMessage(index, 10, SENT, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(result.newId, 12345);
    assert.equal(result.sourceRemains, true);
    assert.match(result.note, /still in imap:\/\/AAA-111\/INBOX as well.*a move should not leave behind/);
    // A move that left a copy behind is not something to undo by moving back.
    assert.doesNotMatch(result.note, /back to undo/);
  });

  it("says so when the source could not be checked, instead of calling it gone", () => {
    const s = stub("move-unknown-source", { stdout: "12345\u001funknown" });
    const result = withIndex((index) => moveMessage(index, 10, SENT, { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(result.sourceRemains, null);
    assert.match(result.note, /could not be confirmed; check it in Mail/);
  });
});

describe("moveMessage across accounts (#66)", () => {
  const OTHER_IMAP = "imap://CCC-333/Archive";
  const ON_MY_MAC = "local://BBB-222/Outbox";

  it("addresses the destination in its own account once allowed", () => {
    const result = withIndex((index) =>
      moveMessage(index, 10, OTHER_IMAP, { dryRun: true, allowCrossAccount: true, settleSeconds: 7 }),
    );
    assert.equal(result.crossAccount, true);
    assert.deepEqual(result.arguments, [
      "AAA-111",
      "INBOX",
      "10",
      "alerts-10@apple.com",
      "CCC-333",
      "Archive",
      "7",
    ]);
    assert.match(result.note, /cross-account move: a copy to the other server, then a delete here/);
  });

  it("passes an empty account id for On My Mac, which belongs to none", () => {
    const result = withIndex((index) =>
      moveMessage(index, 10, ON_MY_MAC, { dryRun: true, allowCrossAccount: true }),
    );
    assert.equal(result.crossAccount, true);
    assert.deepEqual(result.arguments?.slice(4, 6), ["", "Outbox"]);
  });

  it("waits a minute by default, not the within-account 20 seconds", () => {
    const within = withIndex((index) => moveMessage(index, 10, "imap://AAA-111/Sent%20Messages", { dryRun: true }));
    assert.equal(within.arguments?.[6], "20");
    const across = withIndex((index) =>
      moveMessage(index, 10, OTHER_IMAP, { dryRun: true, allowCrossAccount: true }),
    );
    assert.equal(across.arguments?.[6], "60");
    // An explicit settle time still wins over either default.
    const asked = withIndex((index) =>
      moveMessage(index, 10, OTHER_IMAP, { dryRun: true, allowCrossAccount: true, settleSeconds: 5 }),
    );
    assert.equal(asked.arguments?.[6], "5");
  });

  it("names the leftover copy as Mail's failed delete, and says nothing here can clear it", () => {
    const s = stub("move-cross-remains", { stdout: "777\u001fremains" });
    const result = withIndex((index) =>
      moveMessage(index, 10, OTHER_IMAP, {
        allowCrossAccount: true,
        osascriptPath: s.path,
        isMailRunning: () => true,
      }),
    );
    assert.equal(result.sourceRemains, true);
    assert.match(result.note, /copies to the other account and then deletes here, and the delete did not take/);
    assert.match(result.note, /no delete verb/);
  });

  it("does not offer moving back as an undo, since that is another cross-account move", () => {
    const s = stub("move-cross-clean", { stdout: "777\u001fgone" });
    const result = withIndex((index) =>
      moveMessage(index, 10, OTHER_IMAP, {
        allowCrossAccount: true,
        osascriptPath: s.path,
        isMailRunning: () => true,
      }),
    );
    assert.equal(result.sourceRemains, false);
    assert.match(result.note, /Moving 777 back is itself another cross-account move/);
  });

  it("still refuses a mailbox that is not in the index, flag or no flag", () => {
    assert.throws(
      () => withIndex((index) => moveMessage(index, 10, "imap://CCC-333/Nope", { dryRun: true, allowCrossAccount: true })),
      /No mailbox with url/,
    );
  });

  it("is refused through the MCP tool unless the call asks for it", async () => {
    const s = stub("move-mcp-cross", { stdout: "777\u001fgone" });
    const server = createMailServer(open, { enableWrite: true, osascriptPath: s.path, isMailRunning: () => true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "mailwrite-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const call = (args: Record<string, unknown>) =>
        client.callTool({ name: "move_to_mailbox", arguments: { id: 10, mailbox: OTHER_IMAP, ...args } }) as Promise<{
          isError?: boolean;
          content: { text: string }[];
        }>;
      const refused = await call({});
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /refused unless it is asked for/);
      const allowed = await call({ allowCrossAccount: true });
      assert.notEqual(allowed.isError, true);
      const result = JSON.parse(allowed.content[0].text);
      assert.equal(result.crossAccount, true);
      assert.equal(result.newId, 777);
    } finally {
      await client.close();
    }
  });
});

describe("trashMessages (#73)", () => {
  const TRASH = "imap://AAA-111/Deleted%20Messages";
  // Its own fixture: the shared one has no Trash, and the moves above must
  // keep refusing a destination in another account.
  const trashFixture = createFixtureIndex();
  const db = new DatabaseSync(trashFixture.indexPath);
  db.exec(`
    INSERT INTO mailboxes (ROWID, url, total_count, unread_count) VALUES
      (60, '${TRASH}', 0, 0),
      -- iCloud also carries an unused "Deleted Items"; "Deleted Messages" wins.
      (61, 'imap://AAA-111/Deleted%20Items', 0, 0);
    INSERT INTO message_global_data (ROWID, message_id, message_id_header) VALUES
      (501, 2, '<archived-20@example.com>');
    INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size, global_message_id) VALUES
      (20, 1, 1, 1700000000, 1700000100, 6, 0, 0, 0, 120, 10, 501);
  `);
  db.close();
  after(() => rmSync(trashFixture.dir, { recursive: true, force: true }));
  const withTrashIndex = <T>(fn: (index: ReturnType<typeof open>["index"]) => T): T => {
    const session = openSession({ indexPath: trashFixture.indexPath });
    try {
      return fn(session.index);
    } finally {
      session.close();
    }
  };

  /** Answers the Trash listing (no argv) and the move (seven arguments) differently, as Mail would. */
  function mailStub(name: string, trashes: string, move = "900\u001fgone") {
    const path = join(scratch, `${name}.sh`);
    const log = join(scratch, `${name}.log`);
    writeFileSync(
      path,
      `#!/bin/sh\ncat > /dev/null\nif [ "$1" = "-" ]; then shift; fi\necho "$#" >> "${log}"\n` +
        `if [ "$#" -eq 0 ]; then printf '%s' "${trashes}"; else printf '%s' "${move}"; fi\n`,
    );
    chmodSync(path, 0o755);
    return { path, calls: () => readFileSync(log, "utf8").trim().split("\n") };
  }

  it("guesses the account's Trash by name on a dry run, and says it guessed", () => {
    const result = withTrashIndex((index) => trashMessages(index, [10], { dryRun: true }));
    assert.equal(result.dryRun, true);
    assert.equal(result.moved, 1);
    const [only] = result.results;
    assert.ok(only.ok);
    assert.equal(only.trash, TRASH);
    assert.equal(only.guessed, true);
    assert.equal(only.from, "imap://AAA-111/INBOX");
  });

  it("reports each id on its own, so one failure does not hide the rest", () => {
    // 11 has no Message-ID; 999 does not exist; 20's account has no Trash.
    const result = withTrashIndex((index) => trashMessages(index, [10, 11, 999, 20, 10], { dryRun: true }));
    assert.equal(result.moved, 1);
    assert.equal(result.failed, 3);
    assert.deepEqual(result.results.map((r) => r.id), [10, 11, 999, 20]);
    const errors = result.results.flatMap((r) => (r.ok ? [] : [r.error]));
    assert.match(errors[0], /no Message-ID header/);
    assert.match(errors[1], /999/);
    assert.match(errors[2], /No mailbox in this account is named like a Trash/);
  });

  it("refuses more than the cap in one call", () => {
    const ids = Array.from({ length: MAX_TRASH_IDS + 1 }, (_, i) => i + 1);
    assert.throws(() => withTrashIndex((index) => trashMessages(index, ids, { dryRun: true })), /At most 50/);
    assert.throws(() => withTrashIndex((index) => trashMessages(index, [], { dryRun: true })), /No message ids/);
  });

  it("moves to the mailbox Mail names as the account's Trash, asking once per call", () => {
    const s = mailStub("trash-real", "AAA-111\u001fDeleted Messages\n01523694\u001f[Gmail]/Trash");
    const result = withTrashIndex((index) => trashMessages(index, [10], { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(result.moved, 1);
    const [only] = result.results;
    assert.ok(only.ok);
    assert.equal(only.trash, TRASH);
    assert.equal(only.guessed, false);
    assert.equal(only.newId, 900);
    // The Trash listing, then the move.
    assert.deepEqual(s.calls(), ["0", "7"]);
  });

  it("refuses an account Mail names no Trash for, and never moves it", () => {
    const s = mailStub("trash-none", "CCC-333\u001fTrash");
    const result = withTrashIndex((index) => trashMessages(index, [10], { osascriptPath: s.path, isMailRunning: () => true }));
    assert.equal(result.moved, 0);
    const [only] = result.results;
    assert.ok(!only.ok);
    assert.match(only.error, /names no Trash mailbox for account AAA-111/);
    assert.deepEqual(s.calls(), ["0"]);
  });

  it("refuses a Trash path Mail names that the index does not have", () => {
    const s = mailStub("trash-unknown-path", "AAA-111\u001fPapierkorb");
    const result = withTrashIndex((index) => trashMessages(index, [10], { osascriptPath: s.path, isMailRunning: () => true }));
    const [only] = result.results;
    assert.ok(!only.ok);
    assert.match(only.error, /names "Papierkorb" as this account's Trash, but the index has no mailbox/);
    assert.deepEqual(s.calls(), ["0"]);
  });

  it("matches Mail's Trash name to the index whatever its Unicode normalisation", () => {
    const db = new DatabaseSync(trashFixture.indexPath);
    db.exec(`
      INSERT INTO mailboxes (ROWID, url, total_count, unread_count)
        VALUES (62, 'imap://CCC-333/${encodeURIComponent("Éléments supprimés".normalize("NFD"))}', 0, 0);
    `);
    db.close();
    const s = mailStub("trash-nfc", `CCC-333\u001f${"Éléments supprimés".normalize("NFC")}`);
    const result = withTrashIndex((index) => trashMessages(index, [20], { osascriptPath: s.path, isMailRunning: () => true }));
    const [only] = result.results;
    assert.ok(only.ok, JSON.stringify(only));
    assert.equal(only.to, `imap://CCC-333/${encodeURIComponent("Éléments supprimés".normalize("NFD"))}`);
  });

  it("refuses a message that is already in the Trash", () => {
    const db = new DatabaseSync(trashFixture.indexPath);
    db.exec(`
      INSERT INTO message_global_data (ROWID, message_id, message_id_header) VALUES (502, 3, '<binned-21@example.com>');
      INSERT INTO messages (ROWID, sender, subject, date_sent, date_received, mailbox, read, flagged, deleted, conversation_id, size, global_message_id)
        VALUES (21, 1, 1, 1700000000, 1700000100, 60, 0, 0, 0, 121, 10, 502);
    `);
    db.close();
    const result = withTrashIndex((index) => trashMessages(index, [21], { dryRun: true }));
    const [only] = result.results;
    assert.ok(!only.ok);
    assert.match(only.error, /already in imap:\/\/AAA-111\/Deleted%20Messages/);
  });

  it("only reads in the Trash listing script, and rebuilds nested paths", () => {
    assert.doesNotMatch(TRASH_MAILBOXES_SCRIPT, /\b(move|delete|set (read|flagged|deleted) status)\b/);
    assert.match(TRASH_MAILBOXES_SCRIPT, /container of current/);
    // Every tell is guarded, so a Mail that quits mid-listing is not relaunched.
    const tells = TRASH_MAILBOXES_SCRIPT.match(/tell application "Mail"/g) ?? [];
    const guarded = TRASH_MAILBOXES_SCRIPT.match(/my requireMail\(\)\n\s+tell application "Mail"/g) ?? [];
    assert.equal(guarded.length, tells.length);
  });
});
