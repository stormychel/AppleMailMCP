#!/usr/bin/env node
//
//  remote-cli.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//
//  The settings half of scripts/applemail-remote (#113): status, toggles,
//  audit view, and the GrokBotMCP import. launchd, Tailscale and the
//  Keychain stay in the shell script. Every toggle is written to the "remote"
//  section of the config file; the running server picks it up on its next
//  request, so nothing here restarts anything.
//

import "./node-check.ts";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { parseAuditLine } from "./remote/audit.ts";
import { canonicalBackend, DEFAULT_DESIRED, readDesired, setBackend } from "./remote/desired.ts";
import {
  allowlistKey,
  assertCanEnableLinks,
  canonicalLinkTarget,
  LINKS_FALLBACK,
  parseLinks,
  setLinkAllowlist,
  splitAllowlist,
} from "./remote/links.ts";
import { formatDoctor, formatHuman, gather } from "./remote/report.ts";
import { patchRemoteSection, readRemoteSettings } from "./remote/settings.ts";
import { serveMatches, type ExposeMode } from "./remote/tailscale.ts";
import {
  assertCanEnable,
  canonicalWriteTarget,
  parseWrites,
  setAllowlist,
  WRITES_FALLBACK,
} from "./remote/writes.ts";

type Env = NodeJS.ProcessEnv;

function onOff(value: string | undefined, usage: string): boolean {
  const action = (value ?? "").toLowerCase();
  if (action !== "on" && action !== "off") throw new Error(usage);
  return action === "on";
}

export function backendCommand(argv: readonly string[], env: Env = process.env): Record<string, unknown> {
  const usage = "usage: backend <mail|cal|reminders|msg|notes> <on|off>";
  const name = argv[0] ?? "";
  const enabled = onOff(argv[1], usage);
  if (!canonicalBackend(name)) throw new Error(`unknown backend "${name}" (expected mail, cal, reminders, msg, notes)`);
  // Start from the stored section and the built-in defaults, never from this shell's
  // APPLEMAIL_REMOTE_ENABLE_* variables: those apply only where the server runs, and
  // writing them here would turn a one-off override into permanent policy.
  const current = readDesired(readRemoteSettings(env), {});
  const next = setBackend(current, name, enabled);
  return patchRemoteSection("sources", { ...DEFAULT_DESIRED }, (raw) => Object.assign(raw, next), env);
}

export function writeCommand(argv: readonly string[], env: Env = process.env): Record<string, unknown> {
  const first = (argv[0] ?? "").toLowerCase();
  const second = argv[1] ?? "";
  if (first === "allow") {
    if (argv.length < 3) {
      throw new Error(
        "usage: write allow <cal|reminders> <comma-separated names>\n" +
          "an empty string clears the list, which lets writes touch every calendar or list",
      );
    }
    const names = splitAllowlist(argv[2] ?? "");
    // Validate before touching the file. A bad entry must not replace a list that is already there.
    setAllowlist(parseWrites(null), second, names);
    const target = canonicalWriteTarget(second);
    return patchRemoteSection("writes", { ...WRITES_FALLBACK }, (raw) => {
      raw[target === "cal" ? "calendars" : "lists"] = names;
    }, env);
  }
  const usage =
    "usage: write <cal|reminders|mail|compose> <on|off>\n       write allow <cal|reminders> <comma-separated names>";
  const enabled = onOff(second, usage);
  const target = canonicalWriteTarget(first);
  if (!target) {
    throw new Error(`unknown write target "${first}" (expected cal, reminders, mail or compose). Messages stays read-only.`);
  }
  return patchRemoteSection("writes", { ...WRITES_FALLBACK }, (raw) => {
    if (enabled) assertCanEnable(parseWrites(JSON.stringify(raw)), target);
    raw[target] = enabled;
  }, env);
}

export function linksCommand(argv: readonly string[], env: Env = process.env): Record<string, unknown> {
  const first = (argv[0] ?? "").toLowerCase();
  const second = argv[1] ?? "";
  if (first === "allow") {
    if (argv.length < 3) {
      throw new Error(
        "usage: links allow <mail|messages> <comma-separated senders or domains>\n" +
          "an empty string clears the list, which exposes every link",
      );
    }
    const names = splitAllowlist(argv[2] ?? "");
    const target = canonicalLinkTarget(second);
    if (!target) throw new Error(`unknown link target "${second}" (expected mail or messages).`);
    // Validate before touching the file. A bad entry must not replace a list.
    setLinkAllowlist(parseLinks(null), target, names);
    return patchRemoteSection("links", { ...LINKS_FALLBACK }, (raw) => {
      raw[allowlistKey(target)] = names;
    }, env);
  }
  const usage =
    "usage: links <mail|messages> <on|off>\n       links allow <mail|messages> <comma-separated senders or domains>";
  const enabled = onOff(second, usage);
  const target = canonicalLinkTarget(first);
  if (!target) throw new Error(`unknown link target "${first}" (expected mail or messages).`);
  return patchRemoteSection("links", { ...LINKS_FALLBACK }, (raw) => {
    if (enabled) assertCanEnableLinks(parseLinks(JSON.stringify(raw)), target);
    raw[target] = enabled;
  }, env);
}

export function hideDeletedCommand(argv: readonly string[], env: Env = process.env): Record<string, unknown> {
  const hide = onOff(argv[0], "usage: hide-deleted <on|off>");
  return patchRemoteSection("options", {}, (raw) => (raw.hideDeleted = hide), env);
}

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Copy GrokBotMCP's toggles into the remote settings: backends.json becomes
 * "sources", writes.json "writes", links.json "links", options.json
 * "options". Each file is copied as it stands (a corrupt allowlist stays
 * corrupt, and so stays fail-closed). A missing file leaves that section
 * alone. Returns the sections it wrote.
 */
export function importGrokBot(stateDir: string, env: Env = process.env): string[] {
  const map: Array<[string, "sources" | "writes" | "links" | "options"]> = [
    ["backends.json", "sources"],
    ["writes.json", "writes"],
    ["links.json", "links"],
    ["options.json", "options"],
  ];
  const done: string[] = [];
  for (const [file, section] of map) {
    const value = readJsonFile(join(stateDir, file));
    if (!value) continue;
    patchRemoteSection(section, {}, (raw) => {
      for (const key of Object.keys(raw)) delete raw[key];
      Object.assign(raw, value);
    }, env);
    done.push(section);
  }
  return done;
}

function auditLines(count: number, env: Env): Record<string, unknown>[] {
  const stateDir = env.APPLEMAIL_REMOTE_STATE_DIR || join(env.HOME ?? "/tmp", ".local/state/applemail/remote");
  const path = env.APPLEMAIL_REMOTE_AUDIT_LOG || join(stateDir, "audit.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .slice(-count)
    .map((line) => parseAuditLine(line))
    .filter((line): line is Record<string, unknown> => line !== null);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk as Buffer));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.resume();
  });
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  switch (cmd) {
    case "status": {
      const { report } = gather();
      process.stdout.write(rest.includes("--json") ? `${JSON.stringify(report)}\n` : `${formatHuman(report)}\n`);
      return 0;
    }
    case "doctor": {
      const { report, scripts } = gather();
      process.stdout.write(`${formatDoctor(report, scripts)}\n`);
      return 0;
    }
    case "backend":
      print(backendCommand(rest));
      return 0;
    case "write":
      print(writeCommand(rest));
      return 0;
    case "links":
      print(linksCommand(rest));
      return 0;
    case "hide-deleted":
      print(hideDeletedCommand(rest));
      return 0;
    case "audit": {
      const json = rest.includes("--json");
      const count = Math.min(200, Math.max(1, Number(rest.find((arg) => arg !== "--json") ?? 40) || 40));
      const lines = auditLines(count, process.env);
      if (json) print(lines);
      else for (const entry of lines) print(entry);
      return 0;
    }
    case "expose-check": {
      // Exit 0 when `tailscale serve status --json` on stdin already matches the mode.
      const mode = rest[0] as ExposeMode;
      const port = Number(rest[1] ?? 0);
      if (mode !== "off" && mode !== "serve" && mode !== "funnel") return 2;
      if (!Number.isFinite(port) || port <= 0) return 2;
      const text = (await readStdin()).trim();
      let json: unknown = {};
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          return 1;
        }
      }
      return serveMatches(json, mode, port) ? 0 : 1;
    }
    case "import-grokbot": {
      const stateDir = rest[0] || join(process.env.HOME ?? "/tmp", ".local/state/grokbotmcp");
      print({ imported: importGrokBot(stateDir) });
      return 0;
    }
    default:
      console.error(
        "usage: remote-cli.ts status [--json] | doctor | backend | write | links | hide-deleted | audit [N] [--json] | expose-check <mode> <port> | import-grokbot [<state dir>]",
      );
      return 2;
  }
}

const entry = basename(process.argv[1] ?? "");
if (entry === "remote-cli.ts" || entry === "remote-cli.js") {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    },
  );
}
