//
//  reminders-server.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createRemindersServer, MCP_MAX_LIMIT } from "../src/reminders-server.ts";
import { openRemindersSession, type RemindersSession } from "../src/reminders/session.ts";
import { createRemindersFixture, REMINDER_IDS } from "./reminders-fixture.ts";

const fixture = createRemindersFixture();

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
});

type ToolResult = { isError?: boolean; content: { text: string }[] };

async function connectClient(
  sessionFactory: () => RemindersSession = () => openRemindersSession({ dbPaths: fixture.dbPaths }),
) {
  const server = createRemindersServer(sessionFactory);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "applereminders-tests", version: "0.0.0" });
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

describe("MCP server", () => {
  it("exposes exactly the read-only tools, all annotated as such", async () => {
    const client = await connectClient();
    try {
      const tools = await client.tools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [
        "get_reminder",
        "list_reminder_lists",
        "search_reminders",
      ]);
      for (const tool of tools) {
        assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} is not marked read-only`);
        assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} is not marked non-destructive`);
      }
    } finally {
      await client.close();
    }
  });

  it("searches with bare-date bounds and the default open status", async () => {
    const client = await connectClient();
    try {
      const result = payload(await client.call("search_reminders", { dueFrom: "2026-09-19", dueTo: "2026-09-30" }));
      assert.equal(result.status, "open");
      assert.ok(result.reminders.some((r: { title: string }) => r.title === "Pay rent"));
      assert.ok(result.reminders.every((r: { completed: boolean }) => !r.completed));
    } finally {
      await client.close();
    }
  });

  it("returns a reminder with its subtasks", async () => {
    const client = await connectClient();
    try {
      const result = payload(await client.call("get_reminder", { id: REMINDER_IDS.packBags }));
      assert.equal(result.subtasks[0].title, "Passport");
    } finally {
      await client.close();
    }
  });

  it("reports failures in the error envelope, including a session that cannot open", async () => {
    const client = await connectClient();
    try {
      const missing = await client.call("get_reminder", { id: REMINDER_IDS.ghost });
      assert.equal(missing.isError, true);
      assert.match(payload(missing).error, /not found locally/);
    } finally {
      await client.close();
    }
    const broken = await connectClient(() => {
      throw new Error("Cannot read the Reminders store (EPERM)");
    });
    try {
      const result = await broken.call("list_reminder_lists");
      assert.equal(result.isError, true);
      assert.match(payload(result).error, /EPERM/);
    } finally {
      await broken.close();
    }
  });

  it("rejects a limit above the MCP cap", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("search_reminders", { limit: MCP_MAX_LIMIT + 1 });
      assert.equal(result.isError, true);
    } finally {
      await client.close();
    }
  });
});
