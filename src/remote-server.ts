#!/usr/bin/env node
//
//  remote-server.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//
//  Remote mode (#109): one MCP endpoint on loopback, ported from GrokBotMCP's
//  gateway. Tailscale Funnel or Serve is the only way in. The secret path and
//  a mandatory bearer token are the only way through. Backends are this
//  repo's own stdio servers; which of them are on is re-read from the
//  "remote" section of the config file, so the menu bar can toggle them
//  without a restart. Calendar and Reminders writes are gateway tools through
//  the EventKit helper, off until that section enables them. Mail writes are
//  the mail server's own tools: that child is restarted with its write or
//  compose flag only while the matching remote toggle is on. Mail and
//  Messages links are off until it turns them on. The local "switches" never
//  apply here.
//
//  Disabled (#122): Grok Bot now runs on the Mac and uses the local servers, so
//  nothing ships or starts this. It refuses to run unless APPLEMAIL_REMOTE_ENABLE=1.
//

import "./node-check.ts";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { createAudit } from "./remote/audit.ts";
import { loadSecretPath, loadToken, secretIsStrong, tokenIsStrong, unsetSecrets } from "./remote/auth.ts";
import { readDesired, type Desired } from "./remote/desired.ts";
import { createEventKitClient, eventKitBin } from "./remote/eventkit.ts";
import { readOptions } from "./remote/options.ts";
import { grantedTools, listQualified, qualify, type ExposedTool, type ToolClient } from "./remote/dispatch.ts";
import { listLinkTools } from "./remote/link-tools.ts";
import { readLinks } from "./remote/links.ts";
import { routeCall } from "./remote/route.ts";
import { readRemoteSettings } from "./remote/settings.ts";
import { readAliases } from "./remote/store-ids.ts";
import { listDefaultTools, listWriteTools } from "./remote/write-tools.ts";
import { readWrites, type WriteConfig } from "./remote/writes.ts";
import { createFront } from "./remote/front.ts";
import {
  BACKENDS,
  backendMode,
  backendScript,
  childEnv,
  exposeTools,
  mailGrantFor,
  type BackendKey,
  type BackendSpec,
  type MailGrants,
} from "./remote/policy.ts";
import { Slots, TokenBucket } from "./remote/ratelimit.ts";
import { redact } from "./remote/redact.ts";
import { assertNoSecrets, type RuntimeStatus } from "./remote/runtime-status.ts";

const HOST = "127.0.0.1";
const VERSION = "0.3.0";
// The backends are this file's siblings, wherever the code is deployed: a
// release under ~/.local/share/applemail or the app's bundled server.
const root = dirname(dirname(fileURLToPath(import.meta.url)));

type LiveBackend = {
  spec: BackendSpec;
  client: Client;
  tools: ExposedTool[];
  withheld: string[];
  /** backendMode of the flags it was started with; a change restarts it. */
  mode: string;
};

function mailGrants(writes: WriteConfig): MailGrants {
  return { write: writes.mail, compose: writes.compose };
}

function home(): string {
  return process.env.HOME ?? "/tmp";
}

function num(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function atomicWrite(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error("backend timed out");
      err.name = "TimeoutError";
      reject(err);
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export function remoteStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.APPLEMAIL_REMOTE_STATE_DIR || join(env.HOME ?? "/tmp", ".local/state/applemail/remote");
}

async function main(): Promise<void> {
  if (process.env.APPLEMAIL_REMOTE_ENABLE !== "1") {
    console.error("[remote] remote mode is disabled (#122). Set APPLEMAIL_REMOTE_ENABLE=1 to run it anyway.");
    process.exit(1);
  }
  const secret = loadSecretPath();
  const token = loadToken();
  unsetSecrets();

  if (!secretIsStrong(secret)) {
    console.error(
      "[remote] secret path missing or not 16–128 characters of [A-Za-z0-9_-] (APPLEMAIL_REMOTE_SECRET_PATH, or Keychain service applemail-remote, account secret-path). Refusing to start.",
    );
    process.exit(2);
  }
  if (!tokenIsStrong(token)) {
    console.error(
      "[remote] bearer token missing or shorter than 16 characters (APPLEMAIL_REMOTE_TOKEN, or Keychain service applemail-remote, account bearer). Refusing to start.",
    );
    process.exit(2);
  }

  const port = num("APPLEMAIL_REMOTE_PORT", 8787);
  const stateDir = remoteStateDir();
  const statusFile = join(stateDir, "status.json");
  const pidFile = join(stateDir, "gateway.pid");
  const auditPath = process.env.APPLEMAIL_REMOTE_AUDIT_LOG || join(stateDir, "audit.log");
  const killSwitch = process.env.APPLEMAIL_REMOTE_KILL_SWITCH || join(home(), ".applemail-remote-off");
  const nodeBin = process.env.APPLEMAIL_REMOTE_NODE_BIN || process.execPath;
  const rateLimitRpm = num("APPLEMAIL_REMOTE_RATE_LIMIT_RPM", 120);
  const rateLimitBurst = num("APPLEMAIL_REMOTE_RATE_LIMIT_BURST", 20);
  const maxConcurrent = num("APPLEMAIL_REMOTE_MAX_CONCURRENT", 4);
  const maxBodyBytes = num("APPLEMAIL_REMOTE_MAX_BODY_BYTES", 512 * 1024);
  const toolTimeoutMs = num("APPLEMAIL_REMOTE_TOOL_TIMEOUT_MS", 60_000);
  const eventkit = createEventKitClient(eventKitBin(), toolTimeoutMs);
  const startedAt = new Date().toISOString();

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);

  const audit = createAudit(auditPath);
  const live = new Map<BackendKey, LiveBackend>();
  const failures = new Map<BackendKey, string>();
  let calls = 0;
  let tail: Promise<void> = Promise.resolve();
  let lastMtime = -1;
  let lastFailAttempt = 0;
  let shuttingDown = false;

  function lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function pipeStderr(key: string, transport: StdioClientTransport): void {
    const stream = transport.stderr;
    if (!stream) return;
    const file = join(stateDir, `backend-${key}.err.log`);
    let buf = "";
    stream.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.length > 64_000) buf = buf.slice(-32_000);
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const text = redact(line.slice(0, 500)).text;
        try {
          writeAppend(file, `${text}\n`);
        } catch {
          // stderr is best-effort
        }
      }
    });
  }

  async function startBackend(spec: BackendSpec, grants: MailGrants): Promise<void> {
    const script = backendScript(root, spec);
    if (!existsSync(script)) {
      const err = new Error("missing backend script");
      err.name = "MissingBackend";
      throw err;
    }
    const client = new Client(
      { name: `applemail-remote-${spec.key}`, version: VERSION },
      { capabilities: {} },
    );
    const transport = new StdioClientTransport({
      command: nodeBin,
      args: [script],
      env: childEnv(spec.key, process.env, grants),
      stderr: "pipe",
    });
    pipeStderr(spec.key, transport);
    // A backend that exits on its own (a crash, or something outside killing it) closes
    // its transport. Dropping it from `live` is what lets reconcile start it again on
    // its next tick; left in, every call to it would fail until the gateway restarted
    // (#20). Only while it is still the live client: stopBackend removes it first, so a
    // deliberate stop is not logged twice.
    client.onclose = () => {
      if (live.get(spec.key)?.client !== client) return;
      live.delete(spec.key);
      audit({ event: "backend_down", backend: spec.label, reason: "exited" });
    };
    try {
      await bounded(client.connect(transport), 20_000);
      const listed = await bounded(client.listTools(), 20_000);
      const tools = listed.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      }));
      const selected = exposeTools(spec.key, tools, grants);
      const exposed: ExposedTool[] = selected.exposed.map((tool) => {
        const grant = mailGrantFor(spec.key, tool.name);
        return {
          key: spec.key,
          label: spec.label,
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(grant ? { grant, annotations: { ...tool.annotations } } : {}),
        };
      });
      const mode = backendMode(spec.key, grants);
      live.set(spec.key, { spec, client, tools: exposed, withheld: selected.withheld, mode });
      audit({
        event: "backend_up",
        backend: spec.label,
        readOnly: mode === "read",
        mode,
        tools: exposed.length,
        withheld: selected.withheld,
      });
    } catch (err) {
      try {
        await client.close();
      } catch {
        // process never came up
      }
      throw err;
    }
  }

  async function stopBackend(key: BackendKey): Promise<void> {
    const item = live.get(key);
    if (!item) return;
    live.delete(key);
    try {
      await item.client.close();
    } catch {
      // already gone
    }
    audit({ event: "backend_down", backend: item.spec.label });
  }

  function writeStatus(desired: Desired): void {
    const status: RuntimeStatus = {
      pid: process.pid,
      startedAt,
      port,
      mode: "raw",
      tokenRequired: true,
      rateLimitRpm,
      rateLimitBurst,
      maxConcurrent,
      backends: BACKENDS.map((spec) => {
        const item = live.get(spec.key);
        const enabled = desired[spec.key];
        return {
          key: spec.key,
          label: spec.label,
          enabled,
          up: Boolean(item),
          tools: item ? item.tools.map((tool) => qualify(spec.key, tool.name)) : [],
          withheld: item?.withheld ?? [],
          mode: item?.mode ?? null,
          errorType: item ? null : enabled ? (failures.get(spec.key) ?? null) : null,
        };
      }),
    };
    assertNoSecrets(status);
    atomicWrite(statusFile, `${JSON.stringify(status, null, 2)}\n`);
    atomicWrite(pidFile, `${process.pid}\n`);
  }

  async function reconcile(force: boolean): Promise<void> {
    if (shuttingDown) return;
    const settings = readRemoteSettings();
    const desired = readDesired(settings);
    const grants = mailGrants(readWrites(settings));
    const mtime = settings.mtimeMs;
    const pending = BACKENDS.some((spec) => desired[spec.key] && !live.has(spec.key));
    // A backend whose flags no longer match the remote toggles is stopped and started again.
    const stale = (key: BackendKey) => {
      const item = live.get(key);
      return Boolean(item && item.mode !== backendMode(key, grants));
    };
    const changed = mtime !== lastMtime;
    if (!force && !changed && !pending) return;
    if (!force && !changed && pending && Date.now() - lastFailAttempt < 30_000) return;
    // Only stopping a backend can disturb a call in flight; starting a missing one cannot,
    // so that never waits. And the wait is bounded: a client holding a GET stream open
    // counts as a call for as long as it stays connected, and every new request queues
    // behind this lock, so an unbounded wait wedged the whole gateway (#22).
    const stopping = BACKENDS.some((spec) => (!desired[spec.key] && live.has(spec.key)) || stale(spec.key));
    if (stopping) {
      const deadline = Date.now() + toolTimeoutMs;
      while (calls > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (pending) lastFailAttempt = Date.now();

    for (const spec of BACKENDS) {
      const want = desired[spec.key];
      if (want && stale(spec.key)) await stopBackend(spec.key);
      const have = live.has(spec.key);
      if (want && !have) {
        try {
          await startBackend(spec, grants);
          failures.delete(spec.key);
        } catch (err) {
          const errorType = err instanceof Error ? err.name : "Error";
          failures.set(spec.key, errorType);
          audit({ event: "backend_failed", backend: spec.label, errorType });
        }
      } else if (!want && have) {
        failures.delete(spec.key);
        await stopBackend(spec.key);
      } else if (!want) {
        failures.delete(spec.key);
      }
    }

    // The snapshot just applied, not a fresh read: an edit made while backends were
    // starting or stopping must still look new on the next tick.
    lastMtime = mtime;
    writeStatus(desired);
  }

  async function beginCall(): Promise<void> {
    await lock(async () => {
      await reconcile(false);
      calls += 1;
    });
  }

  function endCall(): void {
    calls = Math.max(0, calls - 1);
  }

  async function handleMcp(
    body: unknown,
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ): Promise<void> {
    await beginCall();
    try {
      const settings = readRemoteSettings();
      const writes = readWrites(settings);
      // Filtered again per request: a toggle turned off hides its tools before reconcile restarts the child.
      const exposed = grantedTools(
        [...live.values()].flatMap((item) => item.tools),
        mailGrants(writes),
      );
      const clients = new Map<string, ToolClient>();
      for (const [key, item] of live) {
        const backend = item;
        clients.set(key, {
          callTool: (name, args) =>
            backend.client.callTool({ name, arguments: args }) as Promise<unknown>,
        });
      }
      const links = readLinks(settings);
      const exposedKeys = [...new Set(exposed.map((tool) => tool.key))];
      const server = new Server(
        { name: "applemail-remote", version: VERSION },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [...listQualified(exposed), ...listDefaultTools(exposedKeys), ...listWriteTools(writes), ...listLinkTools(links)],
      }));
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const args = (request.params.arguments ?? {}) as Record<string, unknown>;
        const hideDeleted = readOptions(readRemoteSettings()).hideDeleted;
        return (await routeCall({
          name: request.params.name,
          args,
          writes,
          links,
          eventkit,
          exposed,
          clients,
          audit,
          timeoutMs: toolTimeoutMs,
          hideDeleted,
          lookup: (needle, kind) => readAliases(home(), needle, kind),
        })) as never;
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      endCall();
    }
  }

  const http = createFront({
    secretPath: secret,
    token,
    killSwitchPath: killSwitch,
    limiter: new TokenBucket(rateLimitRpm, rateLimitBurst),
    slots: new Slots(maxConcurrent),
    maxBodyBytes,
    audit,
    handle: handleMcp,
  });

  await lock(() => reconcile(true));

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, HOST, () => resolve());
  });

  audit({
    event: "listening",
    host: HOST,
    port,
    mode: "raw",
    tokenRequired: true,
    rateLimitRpm,
    rateLimitBurst,
    maxConcurrent,
    backends: BACKENDS.filter((spec) => live.has(spec.key)).map((spec) => spec.label),
  });

  const timer = setInterval(() => {
    void lock(() => reconcile(false));
  }, 2000);
  timer.unref();

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(timer);
    audit({ event: "shutdown" });
    http.close();
    for (const key of [...live.keys()]) await stopBackend(key);
    try {
      unlinkSync(pidFile);
    } catch {
      // already removed
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGHUP", () => {
    void lock(() => reconcile(true));
  });
}

function writeAppend(path: string, line: string): void {
  appendFileSync(path, line, { mode: 0o600 });
  chmodSync(path, 0o600);
}

// Through realpath, so a symlinked bin (npm's applemail-remote-mcp) still starts it.
function entryName(): string {
  const arg = process.argv[1];
  if (!arg) return "";
  try {
    return basename(realpathSync(arg));
  } catch {
    return basename(arg);
  }
}

const entry = entryName();
if (entry === "remote-server.ts" || entry === "remote-server.js") {
  main().catch((err) => {
    const code =
      err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
    const name = err instanceof Error ? err.name : "Error";
    console.error(`[remote] fatal: ${name}${code ? ` ${code}` : ""}`);
    process.exit(1);
  });
}
