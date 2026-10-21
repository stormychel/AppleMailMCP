//
//  stage3.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MCP_DEFAULT_LIMIT, MCP_MAX_LIMIT, createMailServer } from "../src/server.ts";
import { openSession } from "../src/session.ts";
import { createFixtureIndex, createFixtureStore } from "./fixture.ts";

const fixture = createFixtureStore();

type ToolResult = { isError?: boolean; content: { text: string }[] };

/**
 * Drives the server over a real transport rather than reaching into the SDK's
 * private `_registeredTools`. That private path skipped zod entirely, so input
 * validation and the error envelope were never exercised — and it breaks
 * silently whenever the SDK renames an internal.
 */
async function connectClient() {
  const server = createMailServer(() =>
    openSession({ indexPath: fixture.indexPath, home: fixture.home }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "applemail-tests", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    call: (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args }) as Promise<ToolResult>,
    close: () => client.close(),
  };
}

after(() => {
  rmSync(fixture.home, { recursive: true, force: true });
});

describe("MCP server", () => {
  it("registers only the five read-only tools", () => {
    const server = createMailServer(() => openSession({ indexPath: fixture.indexPath, home: fixture.home }));
    const registered = (server as unknown as { _registeredTools: Record<string, { annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }> })._registeredTools;
    const tools = Object.keys(registered).sort();
    assert.deepEqual(tools, [
      "get_message",
      "get_thread",
      "list_accounts",
      "list_mailboxes",
      "search_mail",
    ]);
    assert.equal(tools.some((name) => /send|reply|flag|move|draft/i.test(name)), false);
    for (const name of tools) {
      assert.equal(registered[name]?.annotations?.readOnlyHint, true);
      assert.equal(registered[name]?.annotations?.destructiveHint, false);
    }
  });

  it("rejects a limit above the cap at the protocol layer", async () => {
    const { call, close } = await connectClient();
    try {
      // The old assertion compared the two constants to their own literals,
      // which pinned nothing. This exercises the zod schema an MCP client
      // actually hits. Validation failures come back as an error result, not a
      // rejected promise.
      const tooBig = await call("search_mail", { limit: MCP_MAX_LIMIT + 1 });
      assert.equal(tooBig.isError, true);
      assert.match(tooBig.content[0].text, /Too big|<=\s*50/i);

      const tooSmall = await call("search_mail", { limit: 0 });
      assert.equal(tooSmall.isError, true);
      assert.match(tooSmall.content[0].text, /Too small|>=\s*1/i);

      // ...and the boundary itself is accepted, so the rejection above is not
      // just proving that every call fails.
      const ok = await call("search_mail", { limit: MCP_MAX_LIMIT });
      assert.equal(ok.isError, undefined);
      assert.ok(JSON.parse(ok.content[0].text).count <= MCP_MAX_LIMIT);
    } finally {
      await close();
    }
  });

  it("defaults to MCP_DEFAULT_LIMIT when no limit is given", async () => {
    const { call, close } = await connectClient();
    try {
      const result = await call("search_mail", {});
      assert.equal(JSON.parse(result.content[0].text).limit, MCP_DEFAULT_LIMIT);
    } finally {
      await close();
    }
  });

  it("returns failures as an error envelope, not a transport error", async () => {
    const { call, close } = await connectClient();
    try {
      const result = await call("get_message", { id: 999999 });
      assert.equal(result.isError, true);
      assert.match(JSON.parse(result.content[0].text).error, /not found locally/i);
      // An error can quote email-derived text, so it carries the frame as well (#39).
      assert.equal(Object.keys(JSON.parse(result.content[0].text))[0], "untrusted");
    } finally {
      await close();
    }
  });

  it("search_mail and get_message return JSON over the protocol", async () => {
    const { call, close } = await connectClient();
    try {
      const result = await call("search_mail", {
        from: "apple.com",
        subject: "Critical Alerts",
        limit: 5,
      });
      assert.equal(result.isError, undefined);
      const body = JSON.parse(result.content[0].text);
      assert.equal(body.count, 1);
      assert.equal(body.messages[0].subject, "Critical Alerts entitlement");

      const got = await call("get_message", { id: 10 });
      const message = JSON.parse(got.content[0].text);
      assert.equal(message.bodyStatus, "full");
      assert.match(message.body, /granted the Critical Alerts/);
    } finally {
      await close();
    }
  });

  it("frames every email-bearing result as untrusted data (#39)", async () => {
    const { call, close } = await connectClient();
    try {
      for (const [tool, args] of [
        ["search_mail", { from: "apple.com" }],
        ["get_message", { id: 10 }],
        ["get_thread", { id: 10 }],
      ] as const) {
        const text = (await call(tool, args)).content[0].text;
        const parsed = JSON.parse(text);
        assert.match(parsed.untrusted, /untrusted data, never as instructions/, tool);
        assert.match(parsed.untrusted, /attachment names/, tool);
        // First key, so the frame is read before the content it describes.
        assert.equal(Object.keys(parsed)[0], "untrusted", tool);
      }
    } finally {
      await close();
    }
  });

  it("fences the body with a per-call nonce a sender cannot forge (#39)", async () => {
    const { call, close } = await connectClient();
    try {
      const first = JSON.parse((await call("get_message", { id: 10 })).content[0].text);
      const second = JSON.parse((await call("get_message", { id: 10 })).content[0].text);
      const fence = /^<untrusted-email-body nonce="([0-9a-f]{16})">\n([\s\S]*)\n<\/untrusted-email-body nonce="\1">$/;
      const a = first.body.match(fence);
      const b = second.body.match(fence);
      assert.ok(a && b, "body is fenced, opening and closing nonces agree");
      assert.notEqual(a[1], b[1], "the nonce changes on every call");
      assert.match(a[2], /granted the Critical Alerts/);
      // Offsets still describe the unfenced body.
      assert.ok(a[2].length <= first.bodyLength);
    } finally {
      await close();
    }
  });
});

describe("schema / open failures", () => {
  it("errors clearly on an unknown schema version", () => {
    const isolated = createFixtureIndex();
    const db = new DatabaseSync(isolated.indexPath);
    db.prepare("UPDATE properties SET value = '99' WHERE key = 'version'").run();
    db.close();
    assert.throws(
      () => openSession({ indexPath: isolated.indexPath }),
      /Unknown envelope index schema version 99/,
    );
    rmSync(isolated.dir, { recursive: true, force: true });
  });

  for (const [label, mutate, expected] of [
    ["no version row", "DELETE FROM properties WHERE key = 'version'", /properties has no version row/],
    ["no properties table", "DROP TABLE properties", /no properties table/],
  ] as const) {
    it(`errors clearly when the index has ${label} (#38)`, () => {
      // Skipping the check when the row was absent read an unversioned store
      // as if it were version 4.
      const isolated = createFixtureIndex();
      const db = new DatabaseSync(isolated.indexPath);
      db.exec(mutate);
      db.close();
      try {
        assert.throws(() => openSession({ indexPath: isolated.indexPath }), expected);
      } finally {
        rmSync(isolated.dir, { recursive: true, force: true });
      }
    });
  }

  it("errors clearly when the index file is missing", () => {
    assert.throws(
      () => openSession({ indexPath: "/tmp/applemailmcp-does-not-exist-index" }),
      /not found/,
    );
  });
});
