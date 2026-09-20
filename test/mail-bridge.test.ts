//
//  mail-bridge.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { launchEnabled, LOCATE_MESSAGE_HANDLER, mailMessageRef, probeMessage } from "../src/mail-bridge.ts";
import { runOsascript } from "../src/osascript.ts";

const scratch = mkdtempSync(join(tmpdir(), "applemailmcp-bridge-"));

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Records the argv and the script it was fed, and answers as told. */
function stub(
  name: string,
  reply: { stdout?: string; stderr?: string; status?: number; sleep?: number },
): { path: string; args: () => string[]; script: () => string } {
  const path = join(scratch, `${name}.sh`);
  const argLog = join(scratch, `${name}.args`);
  const scriptLog = join(scratch, `${name}.script`);
  writeFileSync(
    path,
    `#!/bin/sh\ncat > "${scriptLog}"\nif [ "$1" = "-" ]; then shift; fi\n: > "${argLog}"\n` +
      `for a in "$@"; do printf '%s\\n' "$a" >> "${argLog}"; done\n` +
      (reply.sleep ? `sleep ${reply.sleep}\n` : "") +
      `printf '%s' '${reply.stdout ?? ""}'\nprintf '%s' '${reply.stderr ?? ""}' >&2\nexit ${reply.status ?? 0}\n`,
  );
  chmodSync(path, 0o755);
  return {
    path,
    args: () => readFileSync(argLog, "utf8").split("\n").slice(0, -1),
    script: () => readFileSync(scriptLog, "utf8"),
  };
}

describe("mailMessageRef", () => {
  it("maps an IMAP mailbox URL to the account id and decoded mailbox path", () => {
    assert.deepEqual(mailMessageRef("imap://4A248A75-9746-438E-A11F-30037EDD478A/INBOX", 128097), {
      accountId: "4A248A75-9746-438E-A11F-30037EDD478A",
      mailbox: "INBOX",
      id: 128097,
    });
    // Nested and percent-encoded, as Gmail's are in the index.
    assert.deepEqual(mailMessageRef("imap://01523694-E033/%5BGmail%5D/All%20Mail", 5), {
      accountId: "01523694-E033",
      mailbox: "[Gmail]/All Mail",
      id: 5,
    });
  });

  it("maps an On My Mac mailbox to no account at all", () => {
    assert.deepEqual(mailMessageRef("local://FD5FD9EF/Deleted%20Messages", 9), {
      accountId: null,
      mailbox: "Deleted Messages",
      id: 9,
    });
  });

  it("refuses a scheme nobody has checked, a URL with no mailbox, and a bad id", () => {
    assert.throws(() => mailMessageRef("exchange://X/INBOX", 1), /exchange:\/\/ mailbox/);
    assert.throws(() => mailMessageRef("imap://X", 1), /names no mailbox/);
    assert.throws(() => mailMessageRef("imap://X/INBOX", 0), /Invalid message id/);
    assert.throws(() => mailMessageRef("imap://X/INBOX", 1.5), /Invalid message id/);
  });
});

describe("probeMessage, through a stub osascript", () => {
  it("passes the reference as argv, never as script text, and parses the answer", () => {
    const s = stub("probe", { stdout: "RE: Contact\u001fclyde@example.com\u001ftrue\u001ffalse" });
    const ref = mailMessageRef('imap://ACC/Weird "name"', 42);
    const probe = probeMessage(ref, { osascriptPath: s.path, isMailRunning: () => true });
    assert.deepEqual(probe, { subject: "RE: Contact", sender: "clyde@example.com", read: true, flagged: false });
    assert.deepEqual(s.args(), ["ACC", 'Weird "name"', "42"]);
    // The mailbox name only ever arrives as data.
    assert.equal(s.script().includes("Weird"), false);
    assert.ok(s.script().includes(LOCATE_MESSAGE_HANDLER.trim()));
  });

  it("sends an empty account for an On My Mac mailbox", () => {
    const s = stub("local", { stdout: "x\u001fy\u001ffalse\u001ftrue" });
    const probe = probeMessage(mailMessageRef("local://FD5FD9EF/Outbox", 9), { osascriptPath: s.path, isMailRunning: () => true });
    assert.deepEqual(s.args(), ["", "Outbox", "9"]);
    assert.equal(probe.flagged, true);
  });

  it("explains a message Mail.app no longer has where the index put it", () => {
    const s = stub("gone", { stderr: "execution error: No message with id 7 in mailbox INBOX (-2700)", status: 1 });
    assert.throws(
      () => probeMessage(mailMessageRef("imap://ACC/INBOX", 7), { osascriptPath: s.path, isMailRunning: () => true }),
      /may have been moved or deleted since the index was read/,
    );
  });

  it("explains an account Mail.app no longer has", () => {
    const s = stub("noacct", {
      stderr: 'execution error: Mail got an error: Can’t get account id "OLD". (-1728)',
      status: 1,
    });
    assert.throws(
      () => probeMessage(mailMessageRef("imap://OLD/INBOX", 7), { osascriptPath: s.path, isMailRunning: () => true }),
      /no such mailbox or account; the index may be out of date/,
    );
  });
});

describe("runOsascript", () => {
  it("explains an Automation denial with where to grant it", () => {
    const s = stub("denied", { stderr: "Not authorized to send Apple events to Mail. (-1743)", status: 1 });
    assert.throws(
      () => runOsascript("return 1", [], { app: "Mail", osascriptPath: s.path }),
      /Mail automation is not permitted.*Privacy & Security → Automation/,
    );
  });

  it("gives up on an app that does not answer instead of hanging the call", () => {
    const s = stub("hung", { sleep: 5 });
    const started = Date.now();
    assert.throws(
      () => runOsascript("return 1", [], { app: "Mail", osascriptPath: s.path, timeoutMs: 300 }),
      /Mail did not answer within 300ms.*may still have completed: check Mail before retrying/,
    );
    assert.ok(Date.now() - started < 4000, "the timeout did not cut the call short");
  });

  it("returns null for a script that prints nothing", () => {
    const s = stub("empty", {});
    assert.equal(runOsascript("return", [], { app: "Mail", osascriptPath: s.path }), null);
  });
});

describe("Mail not running (#24)", () => {
  const ref = mailMessageRef("imap://ACC/INBOX", 7);

  it("refuses rather than launching Mail, and says how to opt in", () => {
    const s = stub("notrunning", { stdout: "x\u001fy\u001ffalse\u001ffalse" });
    assert.throws(
      () => probeMessage(ref, { osascriptPath: s.path, isMailRunning: () => false, env: {} }),
      /Mail\.app is not running.*Open Mail and retry, or set APPLEMAIL_LAUNCH=1/,
    );
    // Nothing was run: the stub never wrote its argument log.
    assert.throws(() => s.args(), /ENOENT/);
  });

  it("goes ahead when Mail is running", () => {
    const s = stub("running", { stdout: "Subject\u001fa@b\u001ftrue\u001ffalse" });
    const probe = probeMessage(ref, { osascriptPath: s.path, isMailRunning: () => false, env: { APPLEMAIL_LAUNCH: "1" } });
    assert.equal(probe.subject, "Subject");
  });

  it("guards again inside the script, so a quit mid-call cannot relaunch Mail", () => {
    // The process check and the Apple Event are not atomic; this line runs in
    // the same osascript process, immediately before the first tell.
    assert.match(
      LOCATE_MESSAGE_HANDLER,
      /if not \(application "Mail" is running\) then error "Mail is not running"[\s\S]*tell application "Mail"/,
    );
  });

  it("explains a mid-call quit as nothing having been done", () => {
    const s = stub("quit-midway", { stderr: 'execution error: Mail is not running (-2700)', status: 1 });
    assert.throws(
      () => probeMessage(ref, { osascriptPath: s.path, isMailRunning: () => true }),
      /quit part-way; nothing was done\. Reopen Mail and retry/,
    );
  });

  it("reads the launch opt-in the same way as the write switches", () => {
    assert.equal(launchEnabled({}), false);
    assert.equal(launchEnabled({ APPLEMAIL_LAUNCH: "0" }), false);
    assert.equal(launchEnabled({ APPLEMAIL_LAUNCH: "1" }), true);
    assert.equal(launchEnabled({ APPLEMAIL_LAUNCH: "TRUE" }), true);
  });
});
