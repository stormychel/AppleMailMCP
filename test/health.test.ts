//
//  health.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { healthDir, probe, reportHealth, responsibleApp } from "../src/health.ts";

test("probe sorts open failures into ok, denied and unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(), "amm-health-"));
  try {
    const file = join(dir, "store.db");
    writeFileSync(file, "x");
    assert.equal(probe(() => file).state, "ok");
    assert.equal(probe(() => join(dir, "missing.db")).state, "unavailable");
    const eperm = Object.assign(new Error("EPERM: operation not permitted, scandir"), { code: "EPERM" });
    assert.equal(probe(() => { throw eperm; }).state, "denied");
    // A finder that hides the refusal behind "not found" is caught by listing the root.
    const locked = join(dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    const notFound = () => { throw new Error("Mail store not found"); };
    if (process.getuid?.() !== 0) assert.equal(probe(notFound, locked).state, "denied");
    assert.equal(probe(notFound, join(dir, "nowhere")).state, "unavailable");
    chmodSync(locked, 0o700);
    chmodSync(file, 0o000);
    if (process.getuid?.() !== 0) assert.equal(probe(() => file).state, "denied");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the responsible app is the nearest ancestor inside an app bundle", () => {
  const table = new Map([
    [500, { ppid: 400, comm: "/Users/m/.local/share/applemail/node" }],
    [400, { ppid: 300, comm: "/Users/m/.local/share/claude/versions/2.1.306" }],
    [300, { ppid: 200, comm: "-zsh" }],
    [200, { ppid: 100, comm: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" }],
    [100, { ppid: 1, comm: "/sbin/launchd" }],
    [600, { ppid: 700, comm: "/Users/m/.local/share/applemail/node" }],
    [700, { ppid: 1, comm: "/Applications/Claude.app/Contents/Frameworks/Claude Helper.app/Contents/MacOS/Claude Helper" }],
    [800, { ppid: 900, comm: "/opt/homebrew/bin/node" }],
    [900, { ppid: 1, comm: "/opt/homebrew/bin/node" }],
  ]);
  assert.deepEqual(responsibleApp(table, 500), { name: "Terminal", path: "/System/Applications/Utilities/Terminal.app" });
  assert.deepEqual(responsibleApp(table, 600), { name: "Claude", path: "/Applications/Claude.app" });
  assert.deepEqual(responsibleApp(table, 800), { name: "Background process", path: null });
});

test("a report lands as one file per server and app, and an empty dir turns it off", () => {
  const dir = mkdtempSync(join(tmpdir(), "amm-health-"));
  try {
    const store = join(dir, "store.db");
    writeFileSync(store, "x");
    reportHealth("notes", () => store, undefined, { APPLEMAIL_HEALTH_DIR: join(dir, "health") });
    const files = readdirSync(join(dir, "health"));
    assert.equal(files.length, 1);
    assert.match(files[0], /^notes--.+\.json$/);
    const report = JSON.parse(readFileSync(join(dir, "health", files[0]), "utf8"));
    assert.equal(report.server, "notes");
    assert.equal(report.state, "ok");
    assert.equal(healthDir({ APPLEMAIL_HEALTH_DIR: "" }), null);
    assert.equal(healthDir({}), null);
    assert.equal(healthDir({ HOME: "/Users/m" }), "/Users/m/.local/share/applemail/health");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
