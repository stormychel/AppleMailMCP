//
//  remote-dispatch-front.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sanitizeAudit, type AuditFn } from "../src/remote/audit.ts";
import { dispatchCall, grantedTools, listQualified, type ToolClient } from "../src/remote/dispatch.ts";
import { createFront } from "../src/remote/front.ts";
import { Slots, TokenBucket } from "../src/remote/ratelimit.ts";

const SECRET = "d".repeat(32);
const TOKEN = "e".repeat(32);

test("dispatch redacts the result and does not audit argument values", async () => {
  let called = false;
  const clients = new Map<string, ToolClient>([
    [
      "mail",
      {
        async callTool() {
          called = true;
          return { content: [{ type: "text", text: "Your verification code is 482913." }] };
        },
      },
    ],
  ]);
  const events: Record<string, unknown>[] = [];
  const result = (await dispatchCall(
    [{ key: "mail", label: "Mail", name: "search_mail", inputSchema: { type: "object" } }],
    clients,
    "mail.search_mail",
    { query: "salary-review" },
    (event) => events.push(event),
    1000,
  )) as { content: Array<{ text: string }> };
  assert.equal(called, true);
  assert.equal(result.content[0]?.text.includes("482913"), false);
  assert.equal(JSON.stringify(events).includes("salary-review"), false);
  assert.equal(JSON.stringify(events).includes("482913"), false);
  assert.ok(events.some((event) => event.event === "call_done"));
});

test("a tool that was not exposed cannot be called", async () => {
  let called = false;
  const clients = new Map<string, ToolClient>([
    [
      "cal",
      {
        async callTool() {
          called = true;
          return { content: [{ type: "text", text: "wrote it" }] };
        },
      },
    ],
  ]);
  const result = (await dispatchCall(
    [{ key: "cal", label: "Calendar", name: "list_calendars", inputSchema: {} }],
    clients,
    "cal.create_event",
    { title: "secret meeting" },
    () => undefined,
    1000,
  )) as { isError?: boolean };
  assert.equal(called, false);
  assert.equal(result.isError, true);
});

async function listen(options: {
  killSwitchPath: string;
  limiter: TokenBucket;
  slots: Slots;
  audit: AuditFn;
}): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createFront({
    secretPath: SECRET,
    token: TOKEN,
    killSwitchPath: options.killSwitchPath,
    limiter: options.limiter,
    slots: options.slots,
    maxBodyBytes: 128,
    audit: options.audit,
    handle: async (_body, _req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("bad path and bad token are identical 404s and do not hit the handler", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-front-"));
  const events: Record<string, unknown>[] = [];
  const server = await listen({
    killSwitchPath: join(dir, "off"),
    limiter: new TokenBucket(100, 10),
    slots: new Slots(2),
    audit: (event) => events.push(event),
  });
  try {
    const badPath = await fetch(`http://127.0.0.1:${server.port}/nope`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const badToken = await fetch(`http://127.0.0.1:${server.port}/${SECRET}/mcp`, {
      headers: { authorization: "Bearer wrong-token-value" },
    });
    const good = await fetch(`http://127.0.0.1:${server.port}/${SECRET}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: "{}",
    });
    assert.equal(badPath.status, 404);
    assert.equal(badToken.status, 404);
    assert.equal(await badPath.text(), await badToken.text());
    assert.equal(good.status, 200);
    const blob = JSON.stringify(events);
    assert.equal(blob.includes(SECRET), false);
    assert.equal(blob.includes(TOKEN), false);
    assert.equal(blob.includes("wrong-token"), false);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("kill switch is 503 only after a valid token; probes still get 404", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-front-"));
  const kill = join(dir, "off");
  writeFileSync(kill, "");
  const server = await listen({
    killSwitchPath: kill,
    limiter: new TokenBucket(100, 10),
    slots: new Slots(2),
    audit: () => undefined,
  });
  try {
    const probe = await fetch(`http://127.0.0.1:${server.port}/nope`);
    const paused = await fetch(`http://127.0.0.1:${server.port}/${SECRET}/mcp`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(probe.status, 404);
    assert.equal(paused.status, 503);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("authenticated calls are rate limited", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-front-"));
  const server = await listen({
    killSwitchPath: join(dir, "absent"),
    limiter: new TokenBucket(60, 1),
    slots: new Slots(2),
    audit: () => undefined,
  });
  try {
    const headers = { authorization: `Bearer ${TOKEN}` };
    const url = `http://127.0.0.1:${server.port}/${SECRET}/mcp`;
    const first = await fetch(url, { headers });
    const second = await fetch(url, { headers });
    assert.equal(first.status, 200);
    assert.equal(second.status, 429);
    assert.ok(second.headers.get("retry-after"));
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mail write tool is listed with its own hints and audited with its target id, never its arguments", async () => {
  const exposed = [
    { key: "mail", label: "Mail", name: "search_mail", inputSchema: {} },
    {
      key: "mail",
      label: "Mail",
      name: "compose_draft",
      inputSchema: {},
      grant: "compose" as const,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    { key: "mail", label: "Mail", name: "move_to_trash", inputSchema: {}, grant: "write" as const, annotations: { destructiveHint: true } },
  ];
  const listed = listQualified(exposed);
  assert.deepEqual(listed[0]?.annotations, { readOnlyHint: true });
  // A backend claiming readOnlyHint on a write tool does not carry it through.
  assert.equal(listed[1]?.annotations.readOnlyHint, false);
  assert.equal(listed[2]?.annotations.destructiveHint, true);
  assert.deepEqual(
    grantedTools(exposed, { write: true, compose: false }).map((tool) => tool.name),
    ["search_mail", "move_to_trash"],
  );

  const events: Record<string, unknown>[] = [];
  const clients = new Map<string, ToolClient>([["mail", { callTool: async () => ({ content: [{ type: "text", text: "ok" }] }) }]]);
  await dispatchCall(exposed, clients, "mail.move_to_trash", { id: 42, dryRun: true }, (event) => events.push(event), 1000);
  await dispatchCall(exposed, clients, "mail.move_to_trash", { ids: [5, 6, "7"] }, (event) => events.push(event), 1000);
  await dispatchCall(exposed, clients, "mail.compose_draft", { to: ["a@b.example"], body: "secret body" }, (event) => events.push(event), 1000);
  await dispatchCall(exposed, clients, "mail.search_mail", { id: 7 }, (event) => events.push(event), 1000);
  const calls = events.filter((event) => event.event === "call");
  assert.equal(calls[0]?.targetId, "42");
  // move_to_trash names its messages in ids, and they survive the audit filter.
  assert.deepEqual(sanitizeAudit(calls[1] ?? {}).targetIds, ["5", "6", "7"]);
  assert.equal(calls[1]?.count, 3);
  const fifty = Array.from({ length: 50 }, (_, index) => index + 1);
  const full: Record<string, unknown>[] = [];
  await dispatchCall(exposed, clients, "mail.move_to_trash", { ids: fifty }, (event) => full.push(event), 1000);
  const logged = sanitizeAudit(full.find((event) => event.event === "call") ?? {});
  assert.equal((logged.targetIds as string[]).length, 50);
  assert.equal((logged.targetIds as string[])[49], "50");
  assert.equal(calls[2]?.targetId, undefined);
  assert.equal(calls[2]?.targetIds, undefined);
  assert.equal(calls[3]?.targetId, undefined);
  assert.equal(JSON.stringify(events).includes("secret body"), false);
});
