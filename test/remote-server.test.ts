//
//  remote-server.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readDesired } from "../src/remote/desired.ts";
import { patchRemoteSection, readRemoteSettings, sectionText } from "../src/remote/settings.ts";

const TOKEN = "test-token-0123456789abcdef";
const SECRET = "secret-path-0123456789";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

async function waitFor(check: () => Promise<boolean>, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("timed out");
}

async function rpc(port: number, method: string, params: unknown, token = TOKEN, secret = SECRET): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/${secret}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

test("a remote section is read on its own and the local switches are kept on update", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-settings-"));
  const path = join(dir, "config.json");
  const env = { APPLEMAIL_CONFIG: path };
  try {
    writeFileSync(path, JSON.stringify({ switches: { APPLEMAIL_ENABLE_WRITE: true } }));
    assert.equal(readRemoteSettings(env).section("sources"), null);
    patchRemoteSection("links", { mail: false }, (raw) => (raw.mail = true), env);
    const root = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(root.switches, { APPLEMAIL_ENABLE_WRITE: true });
    assert.deepEqual(root.remote.links, { mail: true });
    assert.equal(readRemoteSettings(env).section("links"), '{"mail":true}');
    assert.equal(sectionText({ remote: [] }, "links"), null);
    assert.equal(sectionText(null, "links"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a config file that is not a JSON object is refused, not overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-settings-"));
  const path = join(dir, "config.json");
  try {
    writeFileSync(path, "{ not json");
    assert.throws(() => patchRemoteSection("sources", {}, () => undefined, { APPLEMAIL_CONFIG: path }), /not a JSON object/);
    assert.equal(readFileSync(path, "utf8"), "{ not json");
    assert.throws(() => patchRemoteSection("sources", {}, () => undefined, { APPLEMAIL_CONFIG: "" }), /no config file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a config file that exists but does not parse turns every remote source off; a missing one gets the defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-settings-"));
  const path = join(dir, "config.json");
  try {
    const missing = readRemoteSettings({ APPLEMAIL_CONFIG: path });
    assert.equal(missing.malformed, false);
    assert.equal(readDesired(missing, {}).mail, true);
    writeFileSync(path, '{"switches": {"APPLEMAIL_ENABLE_WRITE": true},');
    const broken = readRemoteSettings({ APPLEMAIL_CONFIG: path });
    assert.equal(broken.malformed, true);
    assert.deepEqual(Object.values(readDesired(broken, {})), [false, false, false, false, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

type Started = { home: string; config: string; port: number; child: ChildProcess };

async function startRemote(t: { after(fn: () => void): void }, config: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<Started> {
  const home = mkdtempSync(join(tmpdir(), "remote-home-"));
  const path = join(home, "config.json");
  writeFileSync(path, JSON.stringify(config));
  const port = await freePort();
  // Started through a symlink, as npm's applemail-remote-mcp bin would be.
  const link = join(home, "applemail-remote-mcp");
  symlinkSync(join(process.cwd(), "src/remote-server.ts"), link);
  const child = spawn(process.execPath, [link], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      APPLEMAIL_CONFIG: path,
      APPLEMAIL_REMOTE_ENABLE: "1",
      APPLEMAIL_REMOTE_TOKEN: TOKEN,
      APPLEMAIL_REMOTE_SECRET_PATH: SECRET,
      APPLEMAIL_REMOTE_PORT: String(port),
      APPLEMAIL_REMOTE_STATE_DIR: join(home, "state"),
      APPLEMAIL_REMOTE_KILL_SWITCH: join(home, "off"),
      ...extraEnv,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => {
    child.kill("SIGTERM");
    rmSync(home, { recursive: true, force: true });
  });
  await waitFor(async () => {
    try {
      return (await rpc(port, "tools/list", {})).ok;
    } catch {
      return false;
    }
  }, 15_000);
  return { home, config: path, port, child };
}

async function toolNames(port: number): Promise<string[]> {
  const listed = (await (await rpc(port, "tools/list", {})).json()) as { result: { tools: Array<{ name: string }> } };
  return listed.result.tools.map((tool) => tool.name).sort();
}

function mailStatus(home: string): { mode: string; withheld: string[] } {
  const status = JSON.parse(readFileSync(join(home, "state", "status.json"), "utf8"));
  return status.backends.find((item: { key: string }) => item.key === "mail");
}

const MAIL_READ = ["mail.get_message", "mail.get_thread", "mail.list_accounts", "mail.list_mailboxes", "mail.search_mail"];

test("the remote server answers 404 without the secrets and lists only what the remote section allows, whatever the local switches say", async (t) => {
  // Every local switch on, in the file and in the parent environment. None of it may reach the endpoint.
  const { home, port } = await startRemote(
    t,
    {
      switches: { APPLEMAIL_ENABLE_WRITE: true, APPLEMAIL_ENABLE_COMPOSE: true },
      remote: {
        sources: { mail: true, cal: false, reminders: false, msg: false, notes: false },
        writes: { cal: true, reminders: false },
      },
    },
    { APPLEMAIL_ENABLE_WRITE: "1", APPLEMAIL_ENABLE_COMPOSE: "1" },
  );

  assert.equal((await rpc(port, "tools/list", {}, "wrong-token-0123456789")).status, 404);
  assert.equal((await rpc(port, "tools/list", {}, TOKEN, "wrong-secret-0123456789")).status, 404);

  // Remote Calendar write is on, so its gateway tools are listed; nothing else writes.
  assert.deepEqual(await toolNames(port), ["cal.create_event", "cal.delete_event", "cal.update_event", ...MAIL_READ]);

  // The backend itself never registered a write tool: it read no switch file and got no write flag.
  const mail = mailStatus(home);
  assert.deepEqual(mail.withheld, []);
  assert.equal(mail.mode, "read");
  assert.equal(readFileSync(join(home, "state", "status.json"), "utf8").includes(TOKEN), false);

  const refused = (await (await rpc(port, "tools/call", { name: "mail.move_to_trash", arguments: {} })).json()) as {
    result: { isError?: boolean };
  };
  assert.equal(refused.result.isError, true);

  writeFileSync(join(home, "off"), "");
  assert.equal((await rpc(port, "tools/list", {})).status, 503);
});

test("remote Mail write restarts the mail child with its flag, and turning it off hides the tools again", async (t) => {
  const { home, config, port } = await startRemote(t, {
    remote: {
      sources: { mail: true, cal: false, reminders: false, msg: false, notes: false },
      writes: { mail: true },
    },
  });
  const writeTools = ["mail.flag_message", "mail.mark_junk", "mail.mark_read", "mail.move_to_mailbox", "mail.move_to_trash"];
  assert.deepEqual(await toolNames(port), [...writeTools, ...MAIL_READ].sort());
  assert.equal(mailStatus(home).mode, "write");

  const listed = (await (await rpc(port, "tools/list", {})).json()) as {
    result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
  };
  assert.equal(listed.result.tools.find((tool) => tool.name === "mail.move_to_trash")?.annotations?.readOnlyHint, false);

  // Compose on as well: the child comes back with both flags, compose_draft listed.
  patchRemoteSection("writes", {}, (raw) => (raw.compose = true), { APPLEMAIL_CONFIG: config });
  assert.deepEqual(await toolNames(port), [...writeTools, "mail.compose_draft", ...MAIL_READ].sort());
  assert.equal(mailStatus(home).mode, "write+compose");

  patchRemoteSection("writes", {}, (raw) => Object.assign(raw, { mail: false, compose: false }), { APPLEMAIL_CONFIG: config });
  assert.deepEqual(await toolNames(port), MAIL_READ);
  assert.equal(mailStatus(home).mode, "read");
});
