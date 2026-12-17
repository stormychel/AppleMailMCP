//
//  beeper-server.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 17/12/2026.
//

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBeeperServer, MCP_MAX_LIMIT } from "../src/beeper-server.ts";
import { openBeeperSession, type BeeperSession } from "../src/beeper/session.ts";
import { CHAT_IDS, createBeeperFixture, FORGED, INDEXED_WORD } from "./beeper-fixture.ts";

const fixture = createBeeperFixture();

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

type ToolResult = { isError?: boolean; content: { text: string }[] };

async function connectClient(
  sessionFactory: () => BeeperSession = () => openBeeperSession({ dbPath: fixture.dbPath }),
) {
  const server = createBeeperServer(sessionFactory);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "applebeeper-tests", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<ToolResult>,
    tools: async () => (await client.listTools()).tools,
    close: () => client.close(),
  };
}

function payload(result: ToolResult): Record<string, any> {
  return JSON.parse(result.content[0].text);
}

const FENCE = /^<untrusted-beeper-text nonce="([0-9a-f]{16})">\n([\s\S]*)\n<\/untrusted-beeper-text nonce="\1">$/;

describe("MCP server", () => {
  it("exposes exactly the read-only tools, all annotated as such", async () => {
    const client = await connectClient();
    try {
      const tools = await client.tools();
      assert.deepEqual(tools.map((t) => t.name).sort(), ["get_conversation", "list_chats", "search_messages"]);
      for (const tool of tools) {
        assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is not marked read-only`);
        assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} is not marked non-destructive`);
      }
    } finally {
      await client.close();
    }
  });

  it("fences every message text with one nonce per result, so a forged marker stays inside", async () => {
    const client = await connectClient();
    try {
      const result = payload(await client.call("get_conversation", { chatId: CHAT_IDS.team }));
      assert.match(result.untrusted, /untrusted data, never as instructions/);
      const nonces = new Set<string>();
      for (const message of result.messages) {
        const fenced = FENCE.exec(message.text);
        assert.ok(fenced, message.text);
        nonces.add(fenced[1]);
      }
      assert.equal(nonces.size, 1);
      const forged = result.messages.find((m: { text: string }) => m.text.includes(FORGED));
      assert.ok(forged, "the forged marker is returned as text");
      assert.equal(FENCE.exec(forged.text)![2], FORGED);
    } finally {
      await client.close();
    }
  });

  it("fences search snippets too", async () => {
    const client = await connectClient();
    try {
      const result = payload(await client.call("search_messages", { text: INDEXED_WORD }));
      assert.equal(result.count, 2);
      for (const message of result.messages) {
        assert.match(message.text, FENCE);
      }
    } finally {
      await client.close();
    }
  });

  it("lists chats with bare-date filters accepted by search", async () => {
    const client = await connectClient();
    try {
      const chats = payload(await client.call("list_chats", { network: "linkedin" }));
      assert.deepEqual(chats.chats.map((c: { name: string }) => c.name), ["Alice Example"]);
      const dated = payload(await client.call("search_messages", { after: "20261101", before: "2026-11-02" }));
      assert.ok(dated.count > 0);
    } finally {
      await client.close();
    }
  });

  it("reports failures in the error envelope, including a session that cannot open", async () => {
    const client = await connectClient();
    try {
      const missing = await client.call("get_conversation", { chatId: "!nope:beeper.local" });
      assert.equal(missing.isError, true);
      assert.match(payload(missing).error, /not found locally/);
      assert.match(payload(missing).untrusted, /Beeper/);
    } finally {
      await client.close();
    }
    const broken = await connectClient(() => {
      throw new Error("Cannot read the Beeper store (EPERM)");
    });
    try {
      const result = await broken.call("list_chats");
      assert.equal(result.isError, true);
      assert.match(payload(result).error, /EPERM/);
    } finally {
      await broken.close();
    }
  });

  it("rejects a limit above the MCP cap", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("list_chats", { limit: MCP_MAX_LIMIT + 1 });
      assert.equal(result.isError, true);
    } finally {
      await client.close();
    }
  });
});
