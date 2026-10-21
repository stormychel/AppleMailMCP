//
//  mail-compose.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { COMPOSE_SCRIPT, composeDraft, composeEnabled, MAX_RECIPIENTS } from "../src/mail-compose.ts";
import { createMailServer } from "../src/server.ts";
import { openSession } from "../src/session.ts";
import { createFixtureIndex } from "./fixture.ts";

const fixture = createFixtureIndex();
const scratch = mkdtempSync(join(tmpdir(), "applemailmcp-compose-"));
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

describe("compose gate (#22)", () => {
  it("is off unless explicitly enabled, and the write switch does not open it", () => {
    assert.equal(composeEnabled({}), false);
    assert.equal(composeEnabled({ APPLEMAIL_ENABLE_COMPOSE: "0" }), false);
    assert.equal(composeEnabled({ APPLEMAIL_ENABLE_WRITE: "1" }), false);
    assert.equal(composeEnabled({ APPLEMAIL_ENABLE_COMPOSE: "1" }), true);
    assert.equal(composeEnabled({ APPLEMAIL_ENABLE_COMPOSE: "TRUE" }), true);
  });

  async function toolNames(options: { enableWrite: boolean; enableCompose: boolean }) {
    const server = createMailServer(open, options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "compose-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      return (await client.listTools()).tools;
    } finally {
      await client.close();
    }
  }

  it("registers compose_draft only with its own switch on", async () => {
    const writeOnly = await toolNames({ enableWrite: true, enableCompose: false });
    assert.ok(!writeOnly.some((t) => t.name === "compose_draft"));
    const composeOnly = await toolNames({ enableWrite: false, enableCompose: true });
    const tool = composeOnly.find((t) => t.name === "compose_draft");
    assert.ok(tool, "compose_draft missing with the compose switch on");
    assert.equal(tool.annotations?.readOnlyHint, false);
    assert.equal(tool.annotations?.destructiveHint, false);
    assert.equal(tool.annotations?.idempotentHint, false);
    // The compose switch adds compose and nothing else.
    assert.ok(!composeOnly.some((t) => /flag|mark|move/.test(t.name)));
    // And there is no send verb, whatever is switched on.
    const all = await toolNames({ enableWrite: true, enableCompose: true });
    assert.ok(!all.some((t) => /send|reply|forward/.test(t.name)), all.map((t) => t.name).join(", "));
  });
});

describe("composeDraft validation", () => {
  it("passes every value as an argument, lists joined by the unit separator", () => {
    const result = composeDraft(
      {
        to: ["a@example.com", " b@example.com "],
        cc: ["c@example.com"],
        subject: 'Quote " and \\ backslash',
        body: "Line one\nLine two\ttabbed",
        from: "me@example.com",
      },
      { dryRun: true },
    );
    assert.equal(result.opened, false);
    assert.deepEqual(result.to, ["a@example.com", "b@example.com"]);
    assert.deepEqual(result.arguments, [
      'Quote " and \\ backslash',
      "Line one\nLine two\ttabbed",
      "me@example.com",
      "a@example.com\u001fb@example.com",
      "c@example.com",
      "",
    ]);
  });

  it("takes bare addresses only, so nothing can smuggle in a second recipient", () => {
    for (const bad of [
      "Name <a@example.com>",
      "a@example.com, b@example.com",
      "a@example.com;b@example.com",
      "a@example.com\nBcc: x@example.com",
      "a@example",
      "",
      "a\u001fb@example.com",
    ]) {
      assert.throws(() => composeDraft({ to: [bad] }, { dryRun: true }), /not a bare email address/, JSON.stringify(bad));
    }
    assert.throws(() => composeDraft({ to: ["a@example.com"], from: "Me <me@example.com>" }, { dryRun: true }), /from:/);
  });

  it("refuses a subject that is more than one line", () => {
    assert.throws(
      () => composeDraft({ to: ["a@example.com"], subject: "Hi\r\nBcc: x@example.com" }, { dryRun: true }),
      /one line/,
    );
  });

  it("refuses control characters in the body but keeps line breaks and tabs", () => {
    assert.throws(() => composeDraft({ body: "a\u0000b" }, { dryRun: true }), /control characters/);
    assert.equal(composeDraft({ body: "a\r\nb\tc" }, { dryRun: true }).bodyChars, 6);
  });

  it("caps recipients and refuses an empty compose", () => {
    const many = Array.from({ length: MAX_RECIPIENTS }, (_, i) => `r${i}@example.com`);
    assert.throws(() => composeDraft({ to: many, bcc: ["one@example.com"] }, { dryRun: true }), /At most 50 recipients/);
    assert.throws(() => composeDraft({}, { dryRun: true }), /Nothing to compose/);
  });
});

describe("composeDraft, through a stub osascript", () => {
  const run = { isMailRunning: () => true };

  it("reports the window as open and says nothing was sent", () => {
    const s = stub("open", { stdout: "opened" });
    const result = composeDraft({ to: ["a@example.com"], subject: "Hi" }, { ...run, osascriptPath: s.path });
    assert.equal(result.opened, true);
    assert.match(result.note, /Nothing has been sent or saved/);
    assert.deepEqual(s.args(), ["Hi", "", "", "a@example.com", "", ""]);
  });

  it("does not open anything when Mail is not running", () => {
    const s = stub("not-running", { stdout: "opened" });
    assert.throws(
      () => composeDraft({ to: ["a@example.com"] }, { isMailRunning: () => false, osascriptPath: s.path, env: {} }),
      /Mail\.app is not running/,
    );
  });

  it("says a window is open when filling it in failed", () => {
    const s = stub("incomplete", {
      stderr: "execution error: Compose window open but incomplete: Mail got an error. (-2700)",
      status: 1,
    });
    assert.throws(
      () => composeDraft({ to: ["a@example.com"] }, { ...run, osascriptPath: s.path }),
      /already open in Mail with some fields missing.*rather than calling again/,
    );
  });

  it("explains an unknown sender as no window opened", () => {
    const s = stub("sender", { stderr: "execution error: Unknown sender x@example.com (-2700)", status: 1 });
    assert.throws(
      () => composeDraft({ to: ["a@example.com"], from: "x@example.com" }, { ...run, osascriptPath: s.path }),
      /not an address of any account in Mail, so no window was opened/,
    );
  });

  it("does not trust an answer it does not recognise", () => {
    const s = stub("odd", { stdout: "sent" });
    assert.throws(
      () => composeDraft({ to: ["a@example.com"] }, { ...run, osascriptPath: s.path }),
      /unexpected answer.*check Mail before calling again/,
    );
  });

  it("never sends or saves, and opens the window visible from the start (#58)", () => {
    assert.doesNotMatch(COMPOSE_SCRIPT, /\b(send|save)\b/);
    assert.match(COMPOSE_SCRIPT, /make new outgoing message with properties \{[^}]*visible:true\}/);
    // The sender is checked before the window exists.
    assert.ok(COMPOSE_SCRIPT.indexOf("Unknown sender") < COMPOSE_SCRIPT.indexOf("make new outgoing message"));
    // Every tell is guarded, so a Mail that is not running is never launched.
    const tells = COMPOSE_SCRIPT.match(/tell application "Mail"/g) ?? [];
    const guarded = COMPOSE_SCRIPT.match(/my requireMail\(\)\n\s+tell application "Mail"/g) ?? [];
    assert.equal(guarded.length, tells.length);
  });
});
