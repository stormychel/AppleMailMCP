//
//  config.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { configPath, readConfig, SWITCHES, switchEnabled, switchState } from "../src/config.ts";
import { writeEnabled as calendarWriteEnabled } from "../src/calendar/write.ts";
import { deleteEnabled } from "../src/calendar/delete.ts";
import { launchEnabled } from "../src/mail-bridge.ts";
import { composeEnabled } from "../src/mail-compose.ts";
import { writeEnabled as mailWriteEnabled } from "../src/mail-write.ts";
import { writeEnabled as remindersWriteEnabled } from "../src/reminders/write.ts";

const scratch = mkdtempSync(join(tmpdir(), "applemailmcp-config-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
function configWith(content: string): NodeJS.ProcessEnv {
  const path = join(scratch, `config-${n++}.json`);
  writeFileSync(path, content);
  return { APPLEMAIL_CONFIG: path };
}

describe("shared switch config (#80)", () => {
  it("finds the file under HOME, or where APPLEMAIL_CONFIG says, or nowhere", () => {
    assert.equal(configPath({ HOME: "/Users/x" }), "/Users/x/.config/applemail/config.json");
    assert.equal(configPath({ HOME: "/Users/x", APPLEMAIL_CONFIG: "/etc/c.json" }), "/etc/c.json");
    // Empty means no file at all: how the suite and the deploy check stay hermetic.
    assert.equal(configPath({ HOME: "/Users/x", APPLEMAIL_CONFIG: "" }), null);
    assert.equal(configPath({}), null);
  });

  it("turns a switch on from the file when its env var is unset", () => {
    const env = configWith(JSON.stringify({ switches: { APPLEMAIL_ENABLE_WRITE: true } }));
    assert.deepEqual(switchState("APPLEMAIL_ENABLE_WRITE", env), { enabled: true, source: "file" });
    assert.deepEqual(switchState("APPLECAL_ENABLE_DELETE", env), { enabled: false, source: "default" });
  });

  it("lets a set env var win, an empty one included, so the deploy check can force a switch off", () => {
    const on = configWith(JSON.stringify({ switches: { APPLEMAIL_ENABLE_WRITE: true } }));
    assert.deepEqual(switchState("APPLEMAIL_ENABLE_WRITE", { ...on, APPLEMAIL_ENABLE_WRITE: "" }), {
      enabled: false,
      source: "env",
    });
    assert.equal(switchEnabled("APPLEMAIL_ENABLE_WRITE", { ...on, APPLEMAIL_ENABLE_WRITE: "0" }), false);
    const off = configWith(JSON.stringify({ switches: { APPLEMAIL_ENABLE_WRITE: false } }));
    assert.equal(switchEnabled("APPLEMAIL_ENABLE_WRITE", { ...off, APPLEMAIL_ENABLE_WRITE: "1" }), true);
  });

  it("turns nothing on but a literal true", () => {
    for (const value of [1, "1", "true", "yes", null, {}, [true]]) {
      const env = configWith(JSON.stringify({ switches: { APPLEMAIL_ENABLE_WRITE: value } }));
      assert.equal(switchEnabled("APPLEMAIL_ENABLE_WRITE", env), false, JSON.stringify(value));
    }
  });

  it("fails closed on a broken file, and says why", () => {
    for (const [content, problem] of [
      ["{not json", /not valid JSON/],
      ["[]", /no "switches" object/],
      ['{"switches": [true]}', /no "switches" object/],
      ['{"APPLEMAIL_ENABLE_WRITE": true}', /no "switches" object/],
    ] as const) {
      const env = configWith(content);
      assert.equal(switchEnabled("APPLEMAIL_ENABLE_WRITE", env), false, content);
      assert.match(readConfig(env).problem ?? "", problem, content);
    }
    // A missing file is the normal case, not a problem.
    assert.equal(readConfig({ APPLEMAIL_CONFIG: join(scratch, "absent.json") }).problem, null);
  });

  it("reports an unreadable file as a problem rather than a missing one", { skip: process.getuid?.() === 0 }, () => {
    const env = configWith(JSON.stringify({ switches: { APPLEMAIL_ENABLE_WRITE: true } }));
    chmodSync(env.APPLEMAIL_CONFIG!, 0o000);
    assert.equal(switchEnabled("APPLEMAIL_ENABLE_WRITE", env), false);
    assert.match(readConfig(env).problem ?? "", /cannot read it/);
  });

  it("is what every server's gate reads", () => {
    const all = configWith(JSON.stringify({ switches: Object.fromEntries(SWITCHES.map((name) => [name, true])) }));
    for (const gate of [
      mailWriteEnabled,
      composeEnabled,
      launchEnabled,
      calendarWriteEnabled,
      deleteEnabled,
      remindersWriteEnabled,
    ]) {
      assert.equal(gate(all), true, gate.name);
      assert.equal(gate({}), false, gate.name);
    }
  });

  it("is kept out of the suite and the deploy smoke check", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.match(pkg.scripts.test, /^APPLEMAIL_CONFIG= /);
    const deploy = readFileSync(new URL("../scripts/deploy.sh", import.meta.url), "utf8");
    assert.match(deploy, /APPLEMAIL_CONFIG= node --test/);
    assert.match(deploy, /APPLEMAIL_CONFIG: ""/);
    // Nor do the suite's and smoke check's servers write health reports into the real home (#99).
    assert.match(pkg.scripts.test, /APPLEMAIL_HEALTH_DIR= /);
    assert.match(deploy, /APPLEMAIL_HEALTH_DIR= APPLEMAIL_CONFIG= node --test/);
    assert.match(deploy, /cd "\$staging" && APPLEMAIL_HEALTH_DIR= SERVER=/);
    // And every switch is still forced off in the smoke check's env.
    for (const name of SWITCHES.filter((name) => name !== "APPLEMAIL_LAUNCH")) {
      assert.match(deploy, new RegExp(`${name}: ""`), name);
    }
  });
});
