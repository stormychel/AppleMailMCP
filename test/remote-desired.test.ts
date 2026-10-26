//
//  remote-desired.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_DESIRED, parseDesired, readDesired, setBackend } from "../src/remote/desired.ts";
import { patchRemoteSection, readRemoteSettings } from "../src/remote/settings.ts";

test("defaults turn mail, calendar, reminders and notes on, messages off", () => {
  assert.deepEqual(parseDesired(null, {}), DEFAULT_DESIRED);
  assert.equal(DEFAULT_DESIRED.mail, true);
  assert.equal(DEFAULT_DESIRED.cal, true);
  assert.equal(DEFAULT_DESIRED.reminders, true);
  assert.equal(DEFAULT_DESIRED.msg, false);
  assert.equal(DEFAULT_DESIRED.notes, true);
});

test("a state file from before notes existed leaves notes at its default", () => {
  const desired = parseDesired(JSON.stringify({ mail: true, cal: true, reminders: true, msg: false }), {});
  assert.equal(desired.notes, true);
  assert.equal(setBackend(desired, "note", false).notes, false);
});

test("env flags override defaults only when set", () => {
  const desired = parseDesired(null, { APPLEMAIL_REMOTE_ENABLE_MSG: "1", APPLEMAIL_REMOTE_ENABLE_MAIL: "0" });
  assert.equal(desired.msg, true);
  assert.equal(desired.mail, false);
  assert.equal(desired.cal, true);
  assert.equal(desired.reminders, true);
});

test("the state file wins over env so a toggle sticks", () => {
  const desired = parseDesired(
    JSON.stringify({ mail: true, cal: false, reminders: true, msg: true }),
    { APPLEMAIL_REMOTE_ENABLE_MSG: "0", APPLEMAIL_REMOTE_ENABLE_CAL: "1" },
  );
  assert.equal(desired.cal, false);
  assert.equal(desired.msg, true);
});

test("setBackend accepts aliases and the sources section round-trips", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-desired-"));
  const env = { APPLEMAIL_CONFIG: join(dir, "config.json") };
  try {
    const next = setBackend(DEFAULT_DESIRED, "messages", true);
    assert.equal(next.msg, true);
    const off = setBackend(next, "calendar", false);
    patchRemoteSection("sources", {}, (raw) => Object.assign(raw, off), env);
    assert.equal(readDesired(readRemoteSettings(env), {}).cal, false);
    assert.equal(readDesired(readRemoteSettings(env), {}).msg, true);
    assert.equal(readFileSync(env.APPLEMAIL_CONFIG, "utf8").includes("token"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
