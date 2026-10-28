//
//  remote-tailscale-report.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_DESIRED } from "../src/remote/desired.ts";
import { buildReport } from "../src/remote/report.ts";
import type { RuntimeStatus } from "../src/remote/runtime-status.ts";
import { actualMode, parseBackendState, parseServeStatus, serveMatches } from "../src/remote/tailscale.ts";

const funnelJson = {
  TCP: { "443": { HTTPS: true } },
  Web: {
    "stormyminim1.tail.ts.net:443": {
      Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } },
    },
  },
  AllowFunnel: { "stormyminim1.tail.ts.net:443": true },
};

const serveOnlyJson = {
  TCP: { "443": { HTTPS: true } },
  Web: {
    "stormyminim1.tail.ts.net:443": {
      Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } },
    },
  },
  AllowFunnel: { "stormyminim1.tail.ts.net:443": false },
};

test("funnel status is public and serve-only is not", () => {
  assert.equal(serveMatches(funnelJson, "funnel", 8787), true);
  assert.equal(serveMatches(funnelJson, "serve", 8787), false);
  assert.equal(serveMatches(serveOnlyJson, "serve", 8787), true);
  assert.equal(serveMatches({}, "off", 8787), true);
  assert.equal(actualMode(parseServeStatus(funnelJson), 8787), "funnel");
  const dns = parseBackendState({
    BackendState: "Running",
    Self: { DNSName: "stormyminim1.tail.ts.net." },
  });
  assert.equal(dns.state, "Running");
  assert.equal(dns.dnsName, "stormyminim1.tail.ts.net");
});

function runtime(up: boolean): RuntimeStatus {
  return {
    pid: 42,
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
        up,
        tools: up ? ["mail.search_mail", "mail.get_message"] : [],
        withheld: ["create_event"],
        mode: null,
        errorType: null,
      },
      {
        key: "cal",
        label: "Calendar",
        enabled: true,
        up,
        tools: up ? ["cal.list_calendars"] : [],
        withheld: [],
        mode: null,
        errorType: null,
      },
      {
        key: "reminders",
        label: "Reminders",
        enabled: true,
        up: false,
        tools: [],
        withheld: [],
        mode: null,
        errorType: "MissingBackend",
      },
      {
        key: "msg",
        label: "Messages",
        enabled: false,
        up: false,
        tools: [],
        withheld: [],
        mode: null,
        errorType: null,
      },
    ],
  };
}

test("a dead gateway does not keep stale tools exposed", () => {
  const report = buildReport({
    pidAlive: false,
    pid: 42,
    killSwitch: false,
    port: 8787,
    exposeDesired: "funnel",
    serveJson: funnelJson,
    tailscaleState: "Running",
    dnsName: "stormyminim1.tail.ts.net",
    tailscaleMissing: false,
    secretPath: "c".repeat(32),
    tokenPresent: true,
    rateLimitRpm: 120,
    rateLimitBurst: 20,
    maxConcurrent: 4,
    launchAgentGateway: true,
    launchAgentExpose: true,
    desired: DEFAULT_DESIRED,
    runtime: runtime(true),
  });
  assert.equal(report.gateway, "down");
  assert.equal(report.backends.every((backend) => backend.exposed === false), true);
  assert.equal(report.funnel, true);
  assert.equal(report.publicUrl, `https://stormyminim1.tail.ts.net/${"c".repeat(32)}/mcp`);
  assert.equal(JSON.stringify(report).includes("Bearer"), false);
});

test("live status shows mail, calendar and a failed reminders backend, messages off", () => {
  const report = buildReport({
    pidAlive: true,
    pid: 42,
    killSwitch: true,
    port: 8787,
    exposeDesired: "off",
    serveJson: {},
    tailscaleState: "Running",
    dnsName: "stormyminim1.tail.ts.net",
    tailscaleMissing: false,
    secretPath: "c".repeat(32),
    tokenPresent: true,
    rateLimitRpm: 120,
    rateLimitBurst: 20,
    maxConcurrent: 4,
    launchAgentGateway: true,
    launchAgentExpose: true,
    desired: DEFAULT_DESIRED,
    runtime: runtime(true),
  });
  const byKey = Object.fromEntries(report.backends.map((backend) => [backend.key, backend]));
  assert.equal(byKey.mail?.exposed, true);
  assert.equal(byKey.cal?.exposed, true);
  assert.equal(byKey.reminders?.exposed, false);
  assert.equal(byKey.reminders?.errorType, "MissingBackend");
  assert.equal(byKey.msg?.enabled, false);
  assert.equal(report.killSwitch, true);
  assert.equal(report.exposeActual, "off");
  assert.equal(report.mode, "raw");
});
