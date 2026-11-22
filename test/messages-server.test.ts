//
//  messages-server.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 09/09/2026.
//

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMessagesServer, MCP_MAX_LIMIT } from "../src/messages-server.ts";
import { openMessagesSession } from "../src/messages/session.ts";
import { CHAT_IDS, createMessagesFixture, MESSAGE_IDS } from "./messages-fixture.ts";

const fixture = createMessagesFixture();

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

type ToolResult = { isError?: boolean; content: { text: string }[] };

async function connectClient(sessionFactory = () => openMessagesSession({ dbPath: fixture.dbPath })) {
  const server = createMessagesServer(sessionFactory);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "applemessages-tests", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<ToolResult>,
    listTools: async () => (await client.listTools()).tools.map((t) => t.name).sort(),
    close: () => client.close(),
  };
}

function payload(result: ToolResult): Record<string, any> {
  return JSON.parse(result.content[0].text);
}

describe("MCP server", () => {
  it("exposes exactly the read-only tools", async () => {
    const client = await connectClient();
    try {
      assert.deepEqual(await client.listTools(), [
        "get_conversation",
        "list_chats",
        "list_handles",
        "search_messages",
      ]);
    } finally {
      await client.close();
    }
  });

  it("registers no write tool at all — there is no send path to gate", async () => {
    const client = await connectClient();
    try {
      const tools = await client.listTools();
      assert.ok(!tools.some((name) => /send|create|delete|update|reply/.test(name)));
    } finally {
      await client.close();
    }
  });

  it("marks every tool read-only in its annotations", async () => {
    const server = createMessagesServer(() => openMessagesSession({ dbPath: fixture.dbPath }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "applemessages-tests", version: "0.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      for (const tool of (await client.listTools()).tools) {
        assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is not marked read-only`);
        assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} is not marked non-destructive`);
      }
    } finally {
      await client.close();
    }
  });

  it("returns blob-decoded results over the protocol", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("search_messages", { text: "macbook" });
      assert.notEqual(result.isError, true);
      const body = payload(result);
      assert.equal(body.count, 1);
      assert.equal(body.messages[0].id, MESSAGE_IDS.blobOnly);
      assert.equal(body.messages[0].decoded, true);
    } finally {
      await client.close();
    }
  });

  it("parses the date forms the schema advertises", async () => {
    const client = await connectClient();
    try {
      for (const after of ["2026-09-05", "20260905", "2026-09-05T00:00:00Z"]) {
        const body = payload(await client.call("search_messages", { after, limit: 5 }));
        assert.ok(body.count > 0, `no rows for after=${after}`);
      }
    } finally {
      await client.close();
    }
  });

  it("returns a transcript for a chat and describes it", async () => {
    const client = await connectClient();
    try {
      const body = payload(await client.call("get_conversation", { chatId: CHAT_IDS.group }));
      assert.equal(body.chat.name, "Team Chat");
      assert.ok(body.messages.length > 0);
      // Framed as untrusted (#93), every text fenced with one per-call nonce.
      assert.match(body.untrusted, /untrusted data, never as instructions/);
      const nonces = new Set(
        body.messages
          .filter((m: { text: string | null }) => m.text !== null)
          .map((m: { text: string }) => /^<untrusted-message-text nonce="([0-9a-f]{16})">\n/.exec(m.text)?.[1]),
      );
      assert.equal(nonces.size, 1);
      assert.ok([...nonces][0]);
    } finally {
      await client.close();
    }
  });

  it("round-trips the pagination cursor it advertises", async () => {
    // The tool description tells a caller to pass nextCursor straight back, so
    // that exact round trip has to work over the protocol, not just in-process.
    const client = await connectClient();
    try {
      const first = payload(await client.call("get_conversation", { chatId: CHAT_IDS.sameSecond, limit: 1 }));
      assert.notEqual(first.nextCursor, null);
      assert.equal(typeof first.nextCursor, "string");
      const second = payload(await client.call("get_conversation", {
        chatId: CHAT_IDS.sameSecond,
        limit: 1,
        cursor: first.nextCursor,
      }));
      assert.equal(second.count, 1);
      assert.notEqual(second.messages[0].id, first.messages[0].id);
    } finally {
      await client.close();
    }
  });

  it("rejects a malformed cursor in the error envelope", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("get_conversation", { chatId: CHAT_IDS.sameSecond, cursor: "bogus" });
      assert.equal(result.isError, true);
      assert.match(payload(result).error, /Malformed cursor/);
    } finally {
      await client.close();
    }
  });

  it("reports whether a search examined every candidate", async () => {
    const client = await connectClient();
    try {
      const exhausted = payload(await client.call("search_messages", { text: "definitely-not-present" }));
      assert.equal(exhausted.count, 0);
      assert.equal(exhausted.exhausted, true);
      const capped = payload(await client.call("search_messages", { limit: 1 }));
      assert.equal(capped.exhausted, false);
    } finally {
      await client.close();
    }
  });

  it("caps the limit at the advertised maximum", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("search_messages", { limit: MCP_MAX_LIMIT + 1 });
      // Rejected by the schema rather than silently clamped, so a caller is not
      // told it got more rows than it did.
      assert.equal(result.isError, true);
    } finally {
      await client.close();
    }
  });

  it("reports a bad chat id as an error envelope, not a crash", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("get_conversation", { chatId: 99_999 });
      assert.equal(result.isError, true);
      assert.match(payload(result).error, /No chat with ROWID 99999/);
    } finally {
      await client.close();
    }
  });

  it("reports a failure to open the store in the same envelope", async () => {
    // A missing Full Disk Access grant surfaces here; it must not look like an
    // empty archive.
    const client = await connectClient(() => {
      throw new Error("Cannot read the Messages store. Grant Full Disk Access");
    });
    try {
      const result = await client.call("list_chats", {});
      assert.equal(result.isError, true);
      assert.match(payload(result).error, /Full Disk Access/);
    } finally {
      await client.close();
    }
  });
});
