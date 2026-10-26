//
//  report.ts
//  AppleMailMCP
//
//  Local status for scripts/applemail-remote and the menu bar app. The public URL is
//  printed here, on the operator's machine, and is not written to the
//  gateway status file or the audit log.
//

import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadSecretPath, secretIsStrong, tokenPresent, unsetSecrets } from "./auth.ts";
import { readDesired, type Desired } from "./desired.ts";
import { eventKitBin } from "./eventkit.ts";
import { readOptions } from "./options.ts";
import { DEFAULT_LINKS, readLinks, type LinksConfig } from "./links.ts";
import { readRemoteSettings } from "./settings.ts";
import { DEFAULT_WRITES, readWrites, type WriteConfig } from "./writes.ts";
import { BACKENDS, backendScript, type BackendKey } from "./policy.ts";
import type { RuntimeStatus } from "./runtime-status.ts";
import { actualMode, parseBackendState, parseServeStatus, type ExposeMode } from "./tailscale.ts";

export type ReportBackend = {
  key: BackendKey;
  label: string;
  enabled: boolean;
  up: boolean;
  exposed: boolean;
  tools: string[];
  withheld: string[];
  mode: string | null;
  errorType: string | null;
};

export const LABEL_GATEWAY = "com.stormychel.applemailmcp.remote";
export const LABEL_EXPOSE = "com.stormychel.applemailmcp.remote-expose";

export type Report = {
  gateway: "up" | "down";
  pid: number | null;
  killSwitch: boolean;
  mode: "raw";
  port: number;
  exposeDesired: ExposeMode;
  exposeActual: ExposeMode | "unknown";
  tailscale: "running" | "stopped" | "missing";
  dnsName: string | null;
  funnel: boolean;
  serve: boolean;
  publicUrl: string | null;
  secretPathSet: boolean;
  tokenInKeychain: boolean;
  rateLimitRpm: number;
  rateLimitBurst: number;
  maxConcurrent: number;
  launchAgentGateway: boolean;
  launchAgentExpose: boolean;
  hideDeleted: boolean;
  eventkitHelper: boolean;
  writes: WriteConfig;
  links: LinksConfig;
  backends: ReportBackend[];
};

export type ReportInput = {
  pidAlive: boolean;
  pid: number | null;
  killSwitch: boolean;
  port: number;
  exposeDesired: ExposeMode;
  serveJson: unknown | null;
  tailscaleState: string | null;
  dnsName: string | null;
  tailscaleMissing: boolean;
  secretPath: string;
  tokenPresent: boolean;
  rateLimitRpm: number;
  rateLimitBurst: number;
  maxConcurrent: number;
  launchAgentGateway: boolean;
  launchAgentExpose: boolean;
  hideDeleted?: boolean;
  eventkitHelper?: boolean;
  writes?: WriteConfig;
  links?: LinksConfig;
  desired: Desired;
  runtime: RuntimeStatus | null;
};

export function buildReport(input: ReportInput): Report {
  const view = input.serveJson === null ? null : parseServeStatus(input.serveJson);
  const exposeActual = view === null ? "unknown" : actualMode(view, input.port);
  const dnsName = input.dnsName;
  const publicUrl =
    dnsName && secretIsStrong(input.secretPath)
      ? `https://${dnsName}/${input.secretPath}/mcp`
      : null;
  const alive = input.pidAlive;
  const runtime = alive ? input.runtime : null;

  return {
    gateway: alive ? "up" : "down",
    pid: alive ? input.pid : null,
    killSwitch: input.killSwitch,
    mode: "raw",
    port: input.port,
    exposeDesired: input.exposeDesired,
    exposeActual,
    tailscale: input.tailscaleMissing
      ? "missing"
      : input.tailscaleState === "Running"
        ? "running"
        : "stopped",
    dnsName,
    funnel: exposeActual === "funnel",
    serve: exposeActual === "serve" || exposeActual === "funnel",
    publicUrl,
    secretPathSet: secretIsStrong(input.secretPath),
    tokenInKeychain: input.tokenPresent,
    rateLimitRpm: runtime?.rateLimitRpm ?? input.rateLimitRpm,
    rateLimitBurst: runtime?.rateLimitBurst ?? input.rateLimitBurst,
    maxConcurrent: runtime?.maxConcurrent ?? input.maxConcurrent,
    launchAgentGateway: input.launchAgentGateway,
    launchAgentExpose: input.launchAgentExpose,
    hideDeleted: input.hideDeleted !== false,
    eventkitHelper: input.eventkitHelper === true,
    writes: input.writes ?? { ...DEFAULT_WRITES, calendars: [], lists: [] },
    links: input.links ?? { ...DEFAULT_LINKS, mailAllow: [], msgAllow: [] },
    backends: BACKENDS.map((spec) => {
      const row = runtime?.backends.find((item) => item.key === spec.key);
      const enabled = input.desired[spec.key];
      const up = Boolean(row?.up);
      const tools = up ? (row?.tools ?? []) : [];
      return {
        key: spec.key,
        label: spec.label,
        enabled,
        up,
        exposed: enabled && up && tools.length > 0,
        tools,
        withheld: up ? (row?.withheld ?? []) : [],
        mode: up ? (row?.mode ?? null) : null,
        errorType: enabled && alive ? (row?.errorType ?? null) : null,
      };
    }),
  };
}

export function formatHuman(report: Report): string {
  const lines = [
    `gateway: ${report.gateway}${report.pid ? ` (pid ${report.pid})` : ""}`,
    `kill switch: ${report.killSwitch ? "ON — authenticated requests get 503" : "off"}`,
    `mode: ${report.mode}`,
    `expose desired: ${report.exposeDesired}`,
    `expose actual: ${report.exposeActual}`,
    `tailscale: ${report.tailscale}${report.dnsName ? ` (${report.dnsName})` : ""}`,
    `funnel: ${report.funnel ? "on" : "off"}`,
    `token: ${report.tokenInKeychain ? "present in Keychain or environment" : "MISSING"}`,
    `rate limit: ${report.rateLimitRpm}/min, burst ${report.rateLimitBurst}, concurrent ${report.maxConcurrent}`,
    `launch agents: gateway ${report.launchAgentGateway ? "installed" : "not installed"}, expose ${report.launchAgentExpose ? "installed" : "not installed"}`,
    `deleted mail: ${report.hideDeleted ? "hidden unless a call passes includeDeleted" : "included in search and threads"}`,
    `calendar write: ${writeLine(report.writes.cal, report.writes.calendarsValid, report.writes.calendars)}`,
    `reminders write: ${writeLine(report.writes.reminders, report.writes.listsValid, report.writes.lists)}`,
    `mail write: ${report.writes.mail ? "on (flag, mark read/junk, move, trash)" : "off"}`,
    `mail compose: ${report.writes.compose ? "on (compose_draft)" : "off"}`,
    `mail links: ${linkLine(report.links.mail, report.links.mailAllowValid, report.links.mailAllow, report.backends.some((backend) => backend.key === "mail" && backend.enabled))}`,
    `messages links: ${linkLine(report.links.msg, report.links.msgAllowValid, report.links.msgAllow, report.backends.some((backend) => backend.key === "msg" && backend.enabled))}`,
    "backends:",
  ];
  for (const backend of report.backends) {
    const state = !backend.enabled
      ? "off"
      : backend.exposed
        ? `exposed (${backend.tools.length} tools)`
        : backend.errorType
          ? `failed (${backend.errorType})`
          : backend.up
            ? "up, no read tools exposed"
            : report.gateway === "down"
              ? "on, gateway stopped"
              : "starting";
    lines.push(`  ${backend.label}: ${state}`);
  }
  lines.push(report.publicUrl ? `MCP URL: ${report.publicUrl}` : "MCP URL: unavailable (no Tailscale DNS name or secret path)");
  lines.push("header: Authorization: Bearer <token in Keychain>");
  return lines.join("\n");
}

function linkLine(enabled: boolean, valid: boolean, allow: readonly string[], readOn: boolean): string {
  if (!valid) return "OFF — links allowlist in the remote settings is invalid";
  if (!enabled) return "off";
  const names = allow.length === 0 ? "all" : allow.slice(0, 8).join(", ");
  const base = `on (allowlist: ${names})`;
  return readOn ? base : `${base} — read is off, so nothing is exposed`;
}

function writeLine(enabled: boolean, valid: boolean, allow: readonly string[]): string {
  if (!valid) return "OFF — writes allowlist in the remote settings is invalid";
  if (!enabled) return "off";
  if (allow.length === 0) return "on (allowlist: all)";
  return `on (allowlist: ${allow.slice(0, 8).join(", ")})`;
}

function readJson(path: string): unknown | null {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function pidAlive(pid: number | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runJson(bin: string, args: string[]): unknown | null {
  try {
    const out = execFileSync(bin, args, {
      encoding: "utf8",
      timeout: 2500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveTailscale(): string | null {
  const fromEnv = process.env.APPLEMAIL_REMOTE_TAILSCALE_BIN;
  // Set, it is the only candidate, as in scripts/applemail-remote.
  if (fromEnv) return isExecutable(fromEnv) ? fromEnv : null;
  const candidates = [
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function gather(): { report: Report; scripts: Record<BackendKey, boolean> } {
  const home = process.env.HOME ?? homedir();
  const secret = loadSecretPath();
  const hasToken = tokenPresent();
  unsetSecrets();

  const stateDir = process.env.APPLEMAIL_REMOTE_STATE_DIR || join(home, ".local/state/applemail/remote");
  const runtime = readJson(join(stateDir, "status.json")) as RuntimeStatus | null;
  const pidText = existsSync(join(stateDir, "gateway.pid"))
    ? readFileSync(join(stateDir, "gateway.pid"), "utf8").trim()
    : "";
  const pid = Number(pidText || runtime?.pid || 0) || null;
  const alive = pidAlive(pid);
  const modeText = existsSync(join(stateDir, "expose.mode"))
    ? readFileSync(join(stateDir, "expose.mode"), "utf8").trim()
    : "off";
  const exposeDesired: ExposeMode =
    modeText === "serve" || modeText === "funnel" ? modeText : "off";
  const killSwitch = existsSync(process.env.APPLEMAIL_REMOTE_KILL_SWITCH || join(home, ".applemail-remote-off"));
  const tailscaleBin = resolveTailscale();
  const tailscaleJson = tailscaleBin ? runJson(tailscaleBin, ["status", "--json"]) : null;
  const serveJson = tailscaleBin ? runJson(tailscaleBin, ["serve", "status", "--json"]) : null;
  const parsedTs = parseBackendState(tailscaleJson);
  const agents = join(home, "Library/LaunchAgents");
  // The servers this report's own code sits beside, as the remote server resolves them.
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const settings = readRemoteSettings();
  const desired = readDesired(settings);
  const options = readOptions(settings);
  const writes = readWrites(settings);
  const links = readLinks(settings);
  const helper = eventKitBin();
  const num = (name: string, fallback: number) => {
    const value = Number(process.env[name] ?? fallback);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };

  const report = buildReport({
    pidAlive: alive,
    pid,
    killSwitch,
    port: Number(process.env.APPLEMAIL_REMOTE_PORT || runtime?.port || 8787),
    exposeDesired,
    serveJson: tailscaleBin ? serveJson : null,
    tailscaleState: tailscaleBin ? parsedTs.state : null,
    dnsName: parsedTs.dnsName,
    tailscaleMissing: !tailscaleBin,
    secretPath: secret,
    tokenPresent: hasToken,
    rateLimitRpm: num("APPLEMAIL_REMOTE_RATE_LIMIT_RPM", 120),
    rateLimitBurst: num("APPLEMAIL_REMOTE_RATE_LIMIT_BURST", 20),
    maxConcurrent: num("APPLEMAIL_REMOTE_MAX_CONCURRENT", 4),
    launchAgentGateway: existsSync(join(agents, `${LABEL_GATEWAY}.plist`)),
    launchAgentExpose: existsSync(join(agents, `${LABEL_EXPOSE}.plist`)),
    desired,
    hideDeleted: options.hideDeleted,
    eventkitHelper: existsSync(helper),
    writes,
    links,
    runtime,
  });

  const scripts = Object.fromEntries(
    BACKENDS.map((spec) => [spec.key, existsSync(backendScript(root, spec))]),
  ) as Record<BackendKey, boolean>;
  return { report, scripts };
}

export function formatDoctor(report: Report, scripts: Record<BackendKey, boolean>): string {
  const lines = [
    formatHuman(report),
    "",
    "checks:",
    `  secret path: ${report.secretPathSet ? "set" : "missing or too short"}`,
    `  tailscale DNS name: ${report.dnsName ?? "unknown (MagicDNS and HTTPS certificates must be on)"}`,
    `  token: ${report.tokenInKeychain ? "present" : "MISSING — Funnel must stay off"}`,
    `  tailscale: ${report.tailscale}`,
  ];
  for (const spec of BACKENDS) {
    const backend = report.backends.find((item) => item.key === spec.key);
    lines.push(
      `  ${spec.label} script: ${scripts[spec.key] ? "found" : "missing"}${backend?.enabled ? "" : " (backend off)"}`,
    );
  }
  lines.push("  Full Disk Access for the node binary cannot be checked from here.");
  lines.push("  Confirm node in System Settings → Privacy & Security → Full Disk Access.");
  lines.push(
    report.eventkitHelper
      ? "  eventkit helper: built (applemail-eventkit). Calendars and Reminders need Full Access for that binary."
      : "  eventkit helper: not built. Calendar and Reminders write need helpers/eventkit-bridge/build.sh.",
  );
  return lines.join("\n");
}
