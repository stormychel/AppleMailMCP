//
//  get-message-degrade.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//
//  Regression for #35: a body file that exists but cannot be parsed used to
//  fail the whole get_message call, hiding metadata the index had already
//  answered. It must degrade to bodyStatus "unavailable" with the reason.
//

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveBodyFile } from "../src/emlx.ts";
import { getMessage } from "../src/message.ts";
import { createMailServer } from "../src/server.ts";
import { openSession } from "../src/session.ts";
import { createFixtureStore } from "./fixture.ts";

const fixture = createFixtureStore();
const session = openSession({ indexPath: fixture.indexPath, home: fixture.home });

// Message 17 has no body file in the fixture; message 10 lives in the same
// Messages directory, so its path says where 17's would go.
const GHOST = 17;
const messagesDir = dirname(resolveBodyFile(fixture.store, 10, "imap://AAA-111/INBOX").path!);
const ghostPath = join(messagesDir, `${GHOST}.emlx`);

after(() => {
  session.close();
  rmSync(fixture.home, { recursive: true, force: true });
});

function withBody<T>(contents: string, fn: () => Promise<T>): Promise<T> {
  writeFileSync(ghostPath, contents);
  return fn().finally(() => unlinkSync(ghostPath));
}

describe("get_message with a body that cannot be read", () => {
  it("resolves the file first, so the tests below reach the parser", () => {
    writeFileSync(ghostPath, "x");
    try {
      assert.equal(resolveBodyFile(fixture.store, GHOST, "imap://AAA-111/INBOX").path, ghostPath);
    } finally {
      unlinkSync(ghostPath);
    }
  });

  for (const [label, contents, reason] of [
    ["a length line that is not a number", "not-a-length\nSubject: x\n\nbody", /invalid \.emlx length prefix/],
    ["no length line at all", "", /no length line/],
  ] as const) {
    it(`degrades to metadata on ${label}`, async () => {
      const message = await withBody(contents, () => getMessage(session.index, session.store, GHOST));
      assert.equal(message.subject, "Ghost message");
      assert.equal(message.bodyStatus, "unavailable");
      assert.equal(message["body-availability"], "unavailable");
      assert.equal(message.body, null);
      assert.match(message.bodyError ?? "", reason);
      assert.match(message.note, /exists locally but could not be read/);
    });
  }

  it("degrades when the body path is not a file, a fault in this message alone", async () => {
    mkdirSync(ghostPath);
    try {
      const message = await getMessage(session.index, session.store, GHOST);
      assert.equal(message.bodyStatus, "unavailable");
      assert.match(message.bodyError ?? "", /EISDIR/);
    } finally {
      rmdirSync(ghostPath);
    }
  });

  it("fails the call on a permission error instead of calling the body unreadable", async (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root reads a mode-000 file anyway");
      return;
    }
    // EACCES says the process has lost access, which is true of every message
    // behind it. Degrading would spread one fault across many results.
    writeFileSync(ghostPath, "10\nSubject: x\n");
    chmodSync(ghostPath, 0o000);
    try {
      await assert.rejects(getMessage(session.index, session.store, GHOST), /Grant Full Disk Access/);
    } finally {
      chmodSync(ghostPath, 0o644);
      unlinkSync(ghostPath);
    }
  });

  it("still says not found locally when there is no file at all", async () => {
    const message = await getMessage(session.index, session.store, GHOST);
    assert.equal(message.bodyStatus, "unavailable");
    assert.equal(message.bodyError, undefined);
    assert.equal(message.note, "not found locally");
  });

  it("returns a result, not an error, through the MCP tool", async () => {
    const server = createMailServer(() => openSession({ indexPath: fixture.indexPath, home: fixture.home }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "degrade-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const result = (await withBody("garbage\n", () =>
        client.callTool({ name: "get_message", arguments: { id: GHOST } }),
      )) as { isError?: boolean; content: { text: string }[] };
      assert.notEqual(result.isError, true);
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.subject, "Ghost message");
      assert.equal(payload.bodyStatus, "unavailable");
    } finally {
      await client.close();
    }
  });
});
