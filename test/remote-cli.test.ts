//
//  remote-cli.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { backendCommand, hideDeletedCommand, importGrokBot, linksCommand, writeCommand } from "../src/remote-cli.ts";
import { DEFAULT_DESIRED, readDesired } from "../src/remote/desired.ts";
import { DEFAULT_LINKS, readLinks } from "../src/remote/links.ts";
import { readOptions } from "../src/remote/options.ts";
import { buildReport, formatHuman } from "../src/remote/report.ts";
import { readRemoteSettings } from "../src/remote/settings.ts";
import { DEFAULT_WRITES, readWrites } from "../src/remote/writes.ts";

function scratch(): { dir: string; path: string; env: NodeJS.ProcessEnv; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "remote-cli-"));
  const path = join(dir, "config.json");
  return { dir, path, env: { APPLEMAIL_CONFIG: path }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("backend toggles write every source, keep the local switches, and refuse an unknown name", () => {
  const { path, env, done } = scratch();
  try {
    writeFileSync(path, JSON.stringify({ switches: { APPLEMAIL_ENABLE_WRITE: true } }));
    backendCommand(["messages", "on"], env);
    backendCommand(["calendar", "off"], env);
    const root = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(root.switches, { APPLEMAIL_ENABLE_WRITE: true });
    assert.deepEqual(root.remote.sources, { ...DEFAULT_DESIRED, msg: true, cal: false });
    assert.equal(readDesired(readRemoteSettings(env), {}).msg, true);
    assert.throws(() => backendCommand(["photos", "on"], env), /unknown backend/);
    // A shell override applies only where the server runs; a toggle never writes it into the file.
    backendCommand(["notes", "off"], { ...env, APPLEMAIL_REMOTE_ENABLE_MSG: "0", APPLEMAIL_REMOTE_ENABLE_MAIL: "0" });
    const sources = JSON.parse(readFileSync(path, "utf8")).remote.sources;
    assert.equal(sources.msg, true);
    assert.equal(sources.mail, true);
    assert.equal(sources.notes, false);
    assert.throws(() => backendCommand(["mail", "maybe"], env), /usage/);
  } finally {
    done();
  }
});

test("write toggles cover mail and compose, allowlists only calendars and lists", () => {
  const { env, done } = scratch();
  try {
    writeCommand(["mail", "on"], env);
    writeCommand(["compose", "on"], env);
    writeCommand(["cal", "on"], env);
    writeCommand(["allow", "cal", "Home, Work"], env);
    let writes = readWrites(readRemoteSettings(env));
    assert.equal(writes.mail, true);
    assert.equal(writes.compose, true);
    assert.equal(writes.cal, true);
    assert.equal(writes.reminders, false);
    assert.deepEqual(writes.calendars, ["Home", "Work"]);
    writeCommand(["mail", "off"], env);
    writes = readWrites(readRemoteSettings(env));
    assert.equal(writes.mail, false);
    assert.equal(writes.compose, true);
    assert.throws(() => writeCommand(["messages", "on"], env), /Messages stays read-only/);
    assert.throws(() => writeCommand(["allow", "mail", "Inbox"], env), /no allowlist/);
    assert.throws(() => writeCommand(["allow", "cal", "bad\u0007name"], env), /invalid allowlist entry/);
    assert.deepEqual(readWrites(readRemoteSettings(env)).calendars, ["Home", "Work"]);
  } finally {
    done();
  }
});

test("a corrupt calendar allowlist blocks turning Calendar write on, and stays as it is", () => {
  const { path, env, done } = scratch();
  try {
    writeFileSync(path, JSON.stringify({ remote: { writes: { cal: false, calendars: "Home" } } }));
    assert.throws(() => writeCommand(["cal", "on"], env), /invalid/);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).remote.writes.calendars, "Home");
  } finally {
    done();
  }
});

test("the links section round-trips and a bad entry does not replace the list", () => {
  const { path, env, done } = scratch();
  try {
    const turned = linksCommand(["mail", "on"], env);
    assert.equal(turned.mail, true);
    assert.equal(turned.msg, false);
    linksCommand(["messages", "on"], env);
    linksCommand(["allow", "mail", "booking.example, desk@hotel.example"], env);
    linksCommand(["mail", "off"], env);
    const stored = readLinks(readRemoteSettings(env));
    assert.equal(stored.mail, false);
    assert.equal(stored.msg, true);
    assert.deepEqual(stored.mailAllow, ["booking.example", "desk@hotel.example"]);
    assert.throws(() => linksCommand(["allow", "mail", "not a domain"], env), /invalid allowlist entry/);
    assert.deepEqual(readLinks(readRemoteSettings(env)).mailAllow, ["booking.example", "desk@hotel.example"]);
    writeFileSync(path, JSON.stringify({ remote: { links: { mail: false, mailAllow: ["nope"], msg: false, msgAllow: [] } } }));
    assert.throws(() => linksCommand(["mail", "on"], env), /invalid/);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).remote.links.mailAllow[0], "nope");
    assert.throws(() => linksCommand(["cal", "on"], env), /unknown link target/);
  } finally {
    done();
  }
});

test("hide-deleted writes the options section", () => {
  const { env, done } = scratch();
  try {
    hideDeletedCommand(["off"], env);
    assert.equal(readOptions(readRemoteSettings(env), {}).hideDeleted, false);
    hideDeletedCommand(["on"], env);
    assert.equal(readOptions(readRemoteSettings(env), {}).hideDeleted, true);
  } finally {
    done();
  }
});

test("import-grokbot copies each GrokBotMCP state file as it stands and skips the missing ones", () => {
  const { dir, path, env, done } = scratch();
  try {
    const old = join(dir, "grokbotmcp");
    mkdirSync(old);
    writeFileSync(join(old, "backends.json"), JSON.stringify({ mail: true, cal: false, reminders: true, msg: true }));
    writeFileSync(join(old, "writes.json"), JSON.stringify({ cal: true, reminders: false, calendars: ["Home"], lists: [] }));
    writeFileSync(join(old, "links.json"), "{ not json");
    writeFileSync(path, JSON.stringify({ switches: { APPLECAL_ENABLE_WRITE: true }, remote: { links: { mail: true } } }));
    assert.deepEqual(importGrokBot(old, env), ["sources", "writes"]);
    const root = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(root.switches, { APPLECAL_ENABLE_WRITE: true });
    assert.deepEqual(root.remote.links, { mail: true });
    const settings = readRemoteSettings(env);
    assert.equal(readDesired(settings, {}).msg, true);
    assert.equal(readDesired(settings, {}).cal, false);
    assert.deepEqual(readWrites(settings).calendars, ["Home"]);
    assert.equal(readWrites(settings).mail, false);
  } finally {
    done();
  }
});

test("status shows the link and mail write toggles", () => {
  const base = {
    pidAlive: false,
    pid: null,
    killSwitch: false,
    port: 8787,
    exposeDesired: "off" as const,
    serveJson: null,
    tailscaleState: null,
    dnsName: null,
    tailscaleMissing: true,
    secretPath: "",
    tokenPresent: false,
    rateLimitRpm: 120,
    rateLimitBurst: 20,
    maxConcurrent: 4,
    launchAgentGateway: false,
    launchAgentExpose: false,
    desired: DEFAULT_DESIRED,
    runtime: null,
  };
  const off = formatHuman(buildReport(base));
  assert.match(off, /mail links: off/);
  assert.match(off, /messages links: off/);
  assert.match(off, /mail write: off/);
  assert.match(off, /mail compose: off/);
  const on = formatHuman(
    buildReport({
      ...base,
      links: { ...DEFAULT_LINKS, mail: true, msg: true, mailAllow: ["booking.example"], msgAllow: [] },
      writes: { ...DEFAULT_WRITES, mail: true, calendars: [], lists: [] },
    }),
  );
  assert.match(on, /mail links: on \(allowlist: booking\.example\)/);
  assert.match(on, /messages links: on \(allowlist: all\) — read is off, so nothing is exposed/);
  assert.match(on, /mail write: on/);
});

test("the shell script prints its usage and hands settings commands to the CLI", () => {
  const { dir, path, done } = scratch();
  try {
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      APPLEMAIL_CONFIG: path,
      APPLEMAIL_REMOTE_STATE_DIR: join(dir, "state"),
      APPLEMAIL_REMOTE_NODE_BIN: process.execPath,
    };
    const help = spawnSync("scripts/applemail-remote", ["help"], { env, encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /import-grokbot/);
    const write = spawnSync("scripts/applemail-remote", ["write", "mail", "on"], { env, encoding: "utf8" });
    assert.equal(write.status, 0, write.stderr);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).remote.writes.mail, true);
    // Through a symlink, as npm's bin link runs it: the script still finds the CLI beside it.
    const link = join(dir, "applemail-remote");
    symlinkSync(join(process.cwd(), "scripts/applemail-remote"), link);
    const linked = spawnSync(link, ["write", "compose", "on"], { env, encoding: "utf8" });
    assert.equal(linked.status, 0, linked.stderr);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).remote.writes.compose, true);
    const bad = spawnSync("scripts/applemail-remote", ["write", "messages", "on"], { env, encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Messages stays read-only/);
  } finally {
    done();
  }
});

test("uninstall and expose off finish when tailscale is missing", () => {
  const { dir, path, done } = scratch();
  try {
    const agents = join(dir, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    const plist = join(agents, "com.stormychel.applemailmcp.remote.plist");
    writeFileSync(plist, "<plist/>");
    // A launchctl that does nothing, first on PATH: the real one would boot out this
    // user's live remote agents, whatever HOME says.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "launchctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const env = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: dir,
      APPLEMAIL_CONFIG: path,
      APPLEMAIL_REMOTE_STATE_DIR: join(dir, "state"),
      APPLEMAIL_REMOTE_NODE_BIN: process.execPath,
      // Never this Mac's real tailscale: a test must not reset its Serve entries.
      APPLEMAIL_REMOTE_TAILSCALE_BIN: join(dir, "no-tailscale"),
    };
    const off = spawnSync("scripts/applemail-remote", ["expose", "off"], { env, encoding: "utf8" });
    assert.equal(off.status, 0, off.stderr);
    assert.match(off.stdout, /expose: off/);
    const uninstall = spawnSync("scripts/applemail-remote", ["uninstall"], { env, encoding: "utf8" });
    assert.equal(uninstall.status, 0, uninstall.stderr);
    assert.equal(existsSync(plist), false);
    assert.equal(readFileSync(join(dir, "state", "expose.mode"), "utf8").trim(), "off");
  } finally {
    done();
  }
});

test("a leftover install's agents take it down while remote mode is disabled (#122)", () => {
  const { dir, path, done } = scratch();
  try {
    const agents = join(dir, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    const gateway = join(agents, "com.stormychel.applemailmcp.remote.plist");
    const expose = join(agents, "com.stormychel.applemailmcp.remote-expose.plist");
    writeFileSync(gateway, "<plist/>");
    writeFileSync(expose, "<plist/>");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // Records each bootout, so the test sees which agent goes last: the caller must.
    const calls = join(dir, "launchctl.log");
    writeFileSync(join(bin, "launchctl"), `#!/bin/sh\necho "$@" >> "${calls}"\nexit 0\n`, { mode: 0o755 });
    const env = {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: dir,
      APPLEMAIL_CONFIG: path,
      APPLEMAIL_REMOTE_STATE_DIR: join(dir, "state"),
      // A node that moved must not stop the take-down.
      APPLEMAIL_REMOTE_NODE_BIN: join(dir, "no-node"),
      APPLEMAIL_REMOTE_TAILSCALE_BIN: join(dir, "no-tailscale"),
    };
    for (const [cmd, last] of [["run", "remote"], ["apply-expose", "remote-expose"]]) {
      writeFileSync(gateway, "<plist/>");
      writeFileSync(expose, "<plist/>");
      writeFileSync(calls, "");
      const result = spawnSync("scripts/applemail-remote", [cmd], { env, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      const bootouts = readFileSync(calls, "utf8").trim().split("\n").filter((l) => l.startsWith("bootout"));
      assert.equal(bootouts.length, 2);
      assert.ok(bootouts[1].endsWith(`com.stormychel.applemailmcp.${last}`), bootouts.join(" | "));
      assert.equal(existsSync(gateway), false);
      assert.equal(existsSync(expose), false);
      assert.equal(readFileSync(join(dir, "state", "expose.mode"), "utf8").trim(), "off");
    }
    const install = spawnSync("scripts/applemail-remote", ["install"], { env: { ...env, APPLEMAIL_REMOTE_NODE_BIN: process.execPath }, encoding: "utf8" });
    assert.equal(install.status, 2);
    assert.match(install.stderr, /disabled \(#122\)/);
  } finally {
    done();
  }
});
