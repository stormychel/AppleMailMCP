//
//  remote-links.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAudit, sanitizeAudit } from "../src/remote/audit.ts";
import { dispatchCall, type ToolClient } from "../src/remote/dispatch.ts";
import type { EventKitClient } from "../src/remote/eventkit.ts";
import { applyLinkExposure } from "../src/remote/link-expose.ts";
import { listLinkTools } from "../src/remote/link-tools.ts";
import {
  DEFAULT_LINKS,
  classifyEntry,
  linkPermitted,
  linksActive,
  parseLinks,
  type LinksConfig,
} from "../src/remote/links.ts";
import { redactToolResult } from "../src/remote/redact.ts";
import { routeCall } from "../src/remote/route.ts";

const MAGIC = "https://booking.example/confirm?token=AAAAAAAAAAAAAAAAAAAAAAAA";
const PLAIN = "https://example.com/blog/post";
const PHISH = "https://phish.test/reset?token=BBBBBBBBBBBBBBBBBBBBBBBBBB";
const CDN = "https://cdn.example/pic";

function links(partial: Partial<LinksConfig> = {}): LinksConfig {
  return {
    ...DEFAULT_LINKS,
    mailAllow: [],
    msgAllow: [],
    ...partial,
  };
}

function neverEventKit(): EventKitClient {
  return {
    async call() {
      throw new Error("eventkit should not be called");
    },
  };
}

function client(result: unknown, seen?: { args?: Record<string, unknown>; name?: string }): ToolClient {
  return {
    async callTool(name, args) {
      if (seen) {
        seen.name = name;
        seen.args = args;
      }
      return result;
    },
  };
}

async function call(
  name: string,
  config: LinksConfig,
  result: unknown,
  args: Record<string, unknown> = {},
  audit: (event: Record<string, unknown>) => void = () => undefined,
): Promise<unknown> {
  const dot = name.indexOf(".");
  const key = name.slice(0, dot);
  const tool = name.slice(dot + 1);
  return routeCall({
    name,
    args,
    writes: { cal: false, reminders: false, calendars: [], lists: [], calendarsValid: true, listsValid: true },
    links: config,
    eventkit: neverEventKit(),
    exposed: [
      { key, label: key === "mail" ? "Mail" : "Messages", name: tool, inputSchema: { type: "object" } },
    ],
    clients: new Map<string, ToolClient>([[key, client(result)]]),
    audit,
    timeoutMs: 1000,
  });
}

function textOf(result: unknown): string {
  return JSON.stringify(result);
}

test("link toggles default off and a corrupt allowlist fails closed", () => {
  assert.equal(parseLinks(null).mail, false);
  assert.equal(parseLinks(null).msg, false);
  assert.deepEqual(parseLinks(null).mailAllow, []);
  assert.equal(linksActive(parseLinks(null), "mail"), false);
  const corrupt = parseLinks('{"mail":true,"msg":true,"mailAllow":["nope"],"msgAllow":[]}');
  assert.equal(corrupt.mail, true);
  assert.equal(corrupt.mailAllowValid, false);
  assert.equal(linksActive(corrupt, "mail"), false);
  assert.equal(linksActive(corrupt, "msg"), true);
  assert.deepEqual(classifyEntry("desk@booking.example"), { email: "desk@booking.example" });
  assert.deepEqual(classifyEntry("@booking.example"), { domain: "booking.example" });
  assert.deepEqual(classifyEntry("*.booking.example"), { domain: "booking.example" });
  assert.equal(classifyEntry("nope"), null);
  assert.equal(linkPermitted([], [], MAGIC), true);
  assert.equal(linkPermitted(["booking.example"], [], "https://click.booking.example/a"), true);
  assert.equal(linkPermitted(["booking.example"], [], "https://booking.example.evil.test/a"), false);
  assert.equal(linkPermitted(["booking.example"], [], "https://evilbooking.example/a"), false);
  assert.equal(linkPermitted(["desk@booking.example"], ["desk@booking.example"], CDN), true);
  assert.equal(linkPermitted(["desk@booking.example"], ["other@news.test"], PLAIN), false);
});

test("links off matches today's redaction and adds no links array", async () => {
  const body = {
    content: [
      {
        type: "text",
        text: `Reset ${MAGIC} and read ${PLAIN}. Your verification code is 482913. IBAN BE68 5390 0754 7034.`,
      },
    ],
  };
  const events: Record<string, unknown>[] = [];
  const result = await call("mail.get_message", DEFAULT_LINKS, body, { messageId: "m-9" }, (event) => events.push(event));
  assert.deepEqual(result, redactToolResult(body).result);
  assert.equal(textOf(result).includes(MAGIC), false);
  assert.equal(textOf(result).includes("[link removed]"), true);
  assert.equal(textOf(result).includes(PLAIN), true);
  assert.equal(textOf(result).includes("links"), false);
  assert.equal(JSON.stringify(events).includes(MAGIC), false);
  assert.equal(JSON.stringify(events).includes("m-9"), false);
});

test("mail links on keeps credential links, extracts html hrefs, and still redacts codes", async () => {
  const html = `<p>Your verification code is 482913. <a href="${MAGIC}">Cancel booking</a> and ${PLAIN}</p>`;
  const events: Record<string, unknown>[] = [];
  const result = (await call(
    "mail.get_message",
    links({ mail: true }),
    {
      content: [{ type: "text", text: "Thanks for staying" }],
      structuredContent: {
        id: "m-9",
        from: "Hotel <desk@booking.example>",
        body: "Thanks for staying",
        html,
      },
    },
    { messageId: "m-9" },
    (event) => events.push(event),
  )) as {
    content: Array<{ text?: string }>;
    structuredContent: { links: Array<{ url: string; text?: string }>; html: string };
  };
  const blob = textOf(result);
  assert.equal(blob.includes(MAGIC), true);
  assert.equal(blob.includes(PLAIN), true);
  assert.equal(blob.includes("482913"), false);
  assert.equal(blob.includes("[code removed]"), true);
  assert.equal(result.structuredContent.html.includes(MAGIC), true);
  const urls = result.structuredContent.links.map((link) => link.url);
  assert.ok(urls.includes(MAGIC));
  assert.ok(urls.includes(PLAIN));
  assert.equal(result.structuredContent.links.find((link) => link.url === MAGIC)?.text, "Cancel booking");
  assert.ok(result.content.some((item) => item.text?.includes(MAGIC)));
  const done = events.find((event) => event.event === "call_done");
  assert.deepEqual(done?.messageIds, ["m-9"]);
  assert.equal(typeof done?.linksExposed, "number");
  assert.equal(JSON.stringify(events).includes("AAAAAAAAAAAAAAAAAAAAAAAA"), false);
  assert.equal(JSON.stringify(events).includes(MAGIC), false);
});

test("a domain allowlist keeps matching hrefs and drops the rest", async () => {
  const encoded = "https://click.booking.example/c?a=1&amp;b=2";
  const decoded = "https://click.booking.example/c?a=1&b=2";
  const result = (await call(
    "mail.search_mail",
    links({ mail: true, mailAllow: ["booking.example"] }),
    {
      structuredContent: {
        messages: [
          {
            id: "m-1",
            from: "desk@booking.example",
            html: `<a href="${MAGIC}">Stay</a> ${CDN}`,
          },
          {
            id: "m-2",
            from: "evil@phish.test",
            body: PHISH,
          },
          {
            id: "m-3",
            from: "other@news.test",
            html: `<a href="${encoded}">Details</a> ${PLAIN}`,
          },
          {
            id: "m-4",
            from: "other@news.test",
            body: "https://booking.example.evil.test/reset?token=CCCCCCCCCCCCCCCCCCCCCCCC",
          },
        ],
      },
    },
  )) as {
    structuredContent: {
      links: Array<{ url: string; text?: string }>;
      messages: Array<{ id: string; links?: Array<{ url: string; text?: string }>; body?: string; html?: string }>;
    };
  };
  const byId = Object.fromEntries(result.structuredContent.messages.map((message) => [message.id, message]));
  assert.deepEqual(
    byId["m-1"]?.links?.map((link) => link.url).sort(),
    [CDN, MAGIC].sort(),
  );
  assert.equal(byId["m-1"]?.links?.find((link) => link.url === MAGIC)?.text, "Stay");
  assert.equal(textOf(byId["m-2"]).includes(PHISH), false);
  assert.equal(textOf(byId["m-2"]).includes("[link removed]"), true);
  assert.equal(byId["m-2"]?.links, undefined);
  assert.deepEqual(byId["m-3"]?.links, [{ url: decoded, text: "Details" }]);
  assert.equal(textOf(byId["m-3"]).includes(PLAIN), false);
  assert.equal(textOf(byId["m-4"]).includes("booking.example.evil.test"), false);
  const ids = result.structuredContent.links.map((link) => link.url);
  assert.ok(ids.includes(MAGIC));
  assert.ok(ids.includes(decoded));
  assert.equal(ids.includes(PHISH), false);
  assert.equal(ids.includes(PLAIN), false);
});

test("a sender allowlist exposes every link from that sender only", async () => {
  const result = (await call("mail.get_thread", links({ mail: true, mailAllow: ["desk@booking.example"] }), {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          messages: [
            { id: "m-1", from: "Desk <desk@booking.example>", body: `${PHISH} ${CDN}` },
            { id: "m-2", from: "other@news.test", body: `${PLAIN} ${MAGIC}` },
          ],
        }),
      },
    ],
  })) as { content: Array<{ text: string }>; structuredContent: { links: Array<{ url: string }> } };
  const parsed = JSON.parse(result.content[0]!.text) as {
    messages: Array<{ id: string; body: string; links?: Array<{ url: string }> }>;
  };
  const first = parsed.messages[0]!;
  const second = parsed.messages[1]!;
  assert.equal(first.body.includes(PHISH), true);
  assert.equal(first.body.includes(CDN), true);
  assert.deepEqual(first.links?.map((link) => link.url).sort(), [CDN, PHISH].sort());
  assert.equal(second.body.includes(PLAIN), false);
  assert.equal(second.body.includes(MAGIC), false);
  assert.equal(second.body.includes("[link removed]"), true);
  assert.equal(result.structuredContent.links.some((link) => link.url === PHISH), true);
  assert.equal(result.structuredContent.links.some((link) => link.url === PLAIN), false);
});

test("messages links are independent of mail links and of the read toggle's file", async () => {
  const body = { content: [{ type: "text", text: `sign in ${MAGIC}` }] };
  const mailOnly = await call("msg.search_messages", links({ mail: true }), body);
  assert.equal(textOf(mailOnly).includes(MAGIC), false);
  assert.equal(textOf(mailOnly).includes("links"), false);
  const msgOn = await call("msg.get_conversation", links({ msg: true }), {
    content: [{ type: "text", text: "ping" }],
    structuredContent: { guid: "chat-7", text: MAGIC, handle: "+15551212" },
  });
  assert.equal(textOf(msgOn).includes(MAGIC), true);
  const listed = (msgOn as { structuredContent: { links: Array<{ url: string }> } }).structuredContent.links;
  assert.equal(listed[0]?.url, MAGIC);
  const mailbox = await call("mail.list_mailboxes", links({ mail: true }), body);
  assert.equal(textOf(mailbox).includes(MAGIC), false);
  assert.deepEqual(listLinkTools(DEFAULT_LINKS), []);
  assert.equal(listLinkTools(links({ mail: true }))[0]?.name, "mail.get_links");
  assert.equal(listLinkTools(links({ mail: true, mailAllowValid: false })).length, 0);
});

test("javascript and data hrefs are not listed and nothing is fetched", async () => {
  const original = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = (() => {
    fetched = true;
    throw new Error("fetched");
  }) as typeof fetch;
  try {
    const html =
      '<a href="javascript:alert(1)">no</a> <a href="data:text/html,hi">no</a> <a href="https://example.com/a">Yes</a>';
    const exposed = applyLinkExposure({ content: [{ type: "text", text: html }] }, []);
    assert.equal(fetched, false);
    assert.deepEqual(exposed.links, [{ url: "https://example.com/a", text: "Yes" }]);
    assert.equal(textOf(exposed.result).includes("javascript:alert(1)"), true);
    assert.equal(textOf(exposed.result).includes("data:text/html"), true);
  } finally {
    globalThis.fetch = original;
  }
});

test("mail.get_links returns hrefs for one message and does not return the body", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("fetched");
  }) as typeof fetch;
  const seen: { args?: Record<string, unknown>; name?: string } = {};
  const html = '<a href="https://booking.example/cancel?token=DDDDDDDDDDDDDDDDDDDDDDDD">Cancel booking</a>';
  const events: Record<string, unknown>[] = [];
  try {
    const idle = (await routeCall({
      name: "mail.get_links",
      args: { messageId: "m-9" },
      writes: { cal: false, reminders: false, calendars: [], lists: [], calendarsValid: true, listsValid: true },
      links: DEFAULT_LINKS,
      eventkit: neverEventKit(),
      exposed: [{ key: "mail", label: "Mail", name: "get_message", inputSchema: { type: "object", properties: { id: {} } } }],
      clients: new Map<string, ToolClient>([["mail", client({ content: [{ type: "text", text: html }] }, seen)]]),
      audit: () => undefined,
      timeoutMs: 1000,
    })) as { isError?: boolean };
    assert.equal(idle.isError, true);
    assert.equal(seen.name, undefined);

    const result = (await routeCall({
      name: "mail.get_links",
      args: { messageId: "m-9" },
      writes: { cal: false, reminders: false, calendars: [], lists: [], calendarsValid: true, listsValid: true },
      links: links({ mail: true }),
      eventkit: neverEventKit(),
      exposed: [
        {
          key: "mail",
          label: "Mail",
          name: "get_message",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
      ],
      clients: new Map<string, ToolClient>([
        [
          "mail",
          client(
            {
              content: [{ type: "text", text: "Thanks for staying" }],
              structuredContent: { id: "m-9", body: "Thanks for staying", html },
            },
            seen,
          ),
        ],
      ]),
      audit: (event) => events.push(event),
      timeoutMs: 1000,
    })) as { content: Array<{ text: string }>; structuredContent: { messageId: string; links: Array<{ url: string; text?: string }> } };
    assert.equal(seen.name, "get_message");
    assert.deepEqual(seen.args, { id: "m-9" });
    assert.equal(result.structuredContent.messageId, "m-9");
    assert.deepEqual(result.structuredContent.links, [
      { url: "https://booking.example/cancel?token=DDDDDDDDDDDDDDDDDDDDDDDD", text: "Cancel booking" },
    ]);
    assert.equal(textOf(result).includes("Thanks for staying"), false);
    assert.equal(JSON.stringify(events).includes("DDDDDDDDDDDDDDDDDDDDDDDD"), false);
    assert.deepEqual(events.find((event) => event.event === "call_done")?.messageIds, ["m-9"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("mail.get_links forwards an integer id when get_message expects one", async () => {
  const html = '<a href="https://booking.example/cancel?token=DDDDDDDDDDDDDDDDDDDDDDDD">Cancel booking</a>';
  const exposed = [
    {
      key: "mail",
      label: "Mail",
      name: "get_message",
      inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    },
  ];
  const callWith = async (messageId: unknown) => {
    const seen: { args?: Record<string, unknown> } = {};
    const result = (await routeCall({
      name: "mail.get_links",
      args: { messageId },
      writes: { cal: false, reminders: false, calendars: [], lists: [], calendarsValid: true, listsValid: true },
      links: links({ mail: true }),
      eventkit: neverEventKit(),
      exposed,
      clients: new Map<string, ToolClient>([
        ["mail", client({ content: [{ type: "text", text: html }] }, seen)],
      ]),
      audit: () => undefined,
      timeoutMs: 1000,
    })) as { isError?: boolean; content?: Array<{ text: string }> };
    return { seen, result };
  };

  const fromNumber = await callWith(4821);
  assert.deepEqual(fromNumber.seen.args, { id: 4821 });
  assert.equal(fromNumber.result.isError, undefined);
  assert.equal(textOf(fromNumber.result).includes("https://booking.example/cancel"), true);

  const fromText = await callWith("4821");
  assert.deepEqual(fromText.seen.args, { id: 4821 });

  const refused = await callWith("m-9");
  assert.equal(refused.seen.args, undefined);
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content?.[0]?.text ?? "", /integer/);
});

test("audit keeps message ids and drops urls", () => {
  const clean = sanitizeAudit({
    event: "call_done",
    tool: "get_message",
    messageIds: ["m-9"],
    linksExposed: 2,
    url: MAGIC,
    text: MAGIC,
  });
  assert.deepEqual(clean.messageIds, ["m-9"]);
  assert.equal(clean.linksExposed, 2);
  assert.equal(JSON.stringify(clean).includes("booking.example"), false);
});

test("an exposed link is not written into the audit file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-links-audit-"));
  const path = join(dir, "audit.log");
  try {
    const audit = createAudit(path);
    await dispatchCall(
      [{ key: "mail", label: "Mail", name: "get_message", inputSchema: {} }],
      new Map<string, ToolClient>([
        ["mail", client({ content: [{ type: "text", text: MAGIC }], structuredContent: { id: "m-9", body: MAGIC } })],
      ]),
      "mail.get_message",
      { messageId: "m-9" },
      audit,
      1000,
      { links: { enabled: true, allow: [] } },
    );
    const line = readFileSync(path, "utf8");
    assert.equal(line.includes(MAGIC), false);
    assert.equal(line.includes("AAAAAAAAAAAAAAAAAAAAAAAA"), false);
    assert.equal(line.includes("m-9"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
