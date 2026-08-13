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
import { MCP_DEFAULT_LIMIT, MCP_MAX_LIMIT, createMailServer } from "../src/server.ts";
import { openSession } from "../src/session.ts";
import { createFixtureIndex, createFixtureStore } from "./fixture.ts";

const fixture = createFixtureStore();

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

  it("caps MCP search results at 50", () => {
    assert.equal(MCP_DEFAULT_LIMIT, 20);
    assert.equal(MCP_MAX_LIMIT, 50);
  });

  it("search_mail and get_message return JSON via the tool handlers", async () => {
    const server = createMailServer(() => openSession({ indexPath: fixture.indexPath, home: fixture.home }));
    const registered = (server as unknown as {
      _registeredTools: Record<string, { handler: (args: Record<string, unknown>, extra: never) => Promise<{ isError?: boolean; content: { text: string }[] }> }>;
    })._registeredTools;
    const result = await registered.search_mail.handler(
      { from: "apple.com", subject: "Critical Alerts", limit: 5 },
      {} as never,
    );
    assert.equal(result.isError, undefined);
    const body = JSON.parse(result.content[0].text);
    assert.equal(body.count, 1);
    assert.equal(body.messages[0].subject, "Critical Alerts entitlement");

    const got = await registered.get_message.handler({ id: 10 }, {} as never);
    const message = JSON.parse(got.content[0].text);
    assert.equal(message.bodyStatus, "full");
    assert.match(message.body, /granted the Critical Alerts/);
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

  it("errors clearly when the index file is missing", () => {
    assert.throws(
      () => openSession({ indexPath: "/tmp/applemailmcp-does-not-exist-index" }),
      /not found/,
    );
  });
});
