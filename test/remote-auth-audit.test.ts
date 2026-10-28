//
//  remote-auth-audit.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bearerOk, credentialsMatch, pathOk, secretIsStrong, tokenIsStrong } from "../src/remote/auth.ts";
import { createAudit, parseAuditLine, sanitizeAudit } from "../src/remote/audit.ts";
import { assertNoSecrets, type RuntimeStatus } from "../src/remote/runtime-status.ts";

test("path and bearer mismatches are both rejects, including length differences", () => {
  const secret = "a".repeat(32);
  const token = "b".repeat(32);
  assert.equal(pathOk(`/${secret}/mcp`, secret), true);
  assert.equal(pathOk("/mcp", secret), false);
  assert.equal(pathOk(`/${secret}/mcp/extra`, secret), false);
  assert.equal(bearerOk(`Bearer ${token}`, token), true);
  assert.equal(bearerOk("Bearer short", token), false);
  assert.equal(bearerOk(undefined, token), false);
  assert.equal(credentialsMatch("same", "same"), true);
  assert.equal(secretIsStrong(secret), true);
  assert.equal(secretIsStrong("short"), false);
  assert.equal(tokenIsStrong("x".repeat(16)), true);
  assert.equal(tokenIsStrong("short"), false);
});

test("audit drops secrets, prompts and message bodies", () => {
  const clean = sanitizeAudit({
    event: "call",
    backend: "Mail",
    tool: "search_mail",
    argKeys: ["query"],
    token: "super-secret-token",
    prompt: "read the mailbox",
    text: "the message body",
    path: "/secret/mcp",
    url: "https://example.ts.net/secret/mcp",
    redacted: { otp: 2, link: 0, iban: 1, card: 0, raw: "482913" },
    host: "10.0.0.5",
  });
  const blob = JSON.stringify(clean);
  assert.equal(blob.includes("super-secret"), false);
  assert.equal(blob.includes("mailbox"), false);
  assert.equal(blob.includes("message body"), false);
  assert.equal(blob.includes("482913"), false);
  assert.equal(blob.includes("10.0.0.5"), false);
  assert.equal(clean.event, "call");
  assert.deepEqual(clean.redacted, { otp: 2, link: 0, iban: 1, card: 0 });
});

test("audit file round trip stays filtered", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-audit-"));
  const path = join(dir, "audit.log");
  try {
    const audit = createAudit(path);
    audit({ event: "blocked", reason: "bad_token", authorization: "Bearer nope" });
    const line = readFileSync(path, "utf8").trim();
    assert.equal(line.includes("nope"), false);
    assert.equal(line.includes("Bearer"), false);
    const parsed = parseAuditLine(line);
    assert.equal(parsed?.event, "blocked");
    assert.equal(parsed?.reason, "bad_token");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime status rejects secret keys and accepts a normal snapshot", () => {
  const status: RuntimeStatus = {
    pid: 1,
    startedAt: "2026-10-18T00:00:00.000Z",
    port: 8787,
    mode: "raw",
    tokenRequired: true,
    rateLimitRpm: 120,
    rateLimitBurst: 20,
    maxConcurrent: 4,
    backends: [
      {
        key: "mail",
        label: "Mail",
        enabled: true,
        up: true,
        tools: ["mail.search_mail"],
        withheld: ["delete_all_events"],
        mode: "read",
        errorType: null,
      },
    ],
  };
  assert.doesNotThrow(() => assertNoSecrets(status));
  assert.throws(() => assertNoSecrets({ token: "abc" }));
  assert.equal(JSON.stringify(status).includes("publicUrl"), false);
});
