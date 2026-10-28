//
//  remote-deleted.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolClient } from "../src/remote/dispatch.ts";
import { dispatchCall } from "../src/remote/dispatch.ts";
import { isDeletedMailbox, omitDeletedMail } from "../src/remote/deleted.ts";
import { parseOptions, readOptions } from "../src/remote/options.ts";
import { patchRemoteSection, readRemoteSettings } from "../src/remote/settings.ts";

const mailTool = [{ key: "mail", label: "Mail", name: "search_mail", inputSchema: { type: "object" } }];

function mailResult() {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          messages: [
            { id: "1", mailbox: "INBOX", subject: "hello" },
            { id: "2", mailbox: "[Gmail]/Trash", subject: "gmail-trash" },
            { id: "3", mailbox: "Deleted Messages", subject: "apple-deleted" },
            { id: "4", mailboxPath: "Bin", subject: "bin-mail" },
            { id: "5", folder: "Junk", subject: "junk-stays" },
          ],
        }),
      },
    ],
    structuredContent: {
      messages: [
        { mailbox: "INBOX", subject: "keep" },
        { folder: "Trash", subject: "drop-trash" },
        { mailbox: { path: "Accounts/Deleted Messages" }, subject: "drop-nested" },
      ],
    },
  };
}

test("deleted mailbox segments are Trash, Bin and Deleted Messages", () => {
  assert.equal(isDeletedMailbox("[Gmail]/Trash"), true);
  assert.equal(isDeletedMailbox("Deleted Messages"), true);
  assert.equal(isDeletedMailbox("Bin"), true);
  assert.equal(isDeletedMailbox("INBOX"), false);
  assert.equal(isDeletedMailbox("Junk"), false);
  assert.equal(isDeletedMailbox("Trashy"), false);
});

test("omitDeletedMail drops those messages from text JSON and structured content", () => {
  const filtered = omitDeletedMail(mailResult()) as {
    content: Array<{ text: string }>;
    structuredContent: { messages: Array<{ subject: string }> };
  };
  const subjects = JSON.parse(filtered.content[0]!.text).messages.map(
    (message: { subject: string }) => message.subject,
  );
  assert.deepEqual(subjects, ["hello", "junk-stays"]);
  assert.deepEqual(
    filtered.structuredContent.messages.map((message) => message.subject),
    ["keep"],
  );
});

test("search_mail hides deleted mail unless includeDeleted is set", async () => {
  const seen: Record<string, unknown>[] = [];
  const clients = new Map<string, ToolClient>([
    [
      "mail",
      {
        async callTool(_name, args) {
          seen.push(args);
          return mailResult();
        },
      },
    ],
  ]);
  const hidden = (await dispatchCall(
    mailTool,
    clients,
    "mail.search_mail",
    { query: "salary", includeDeleted: false },
    () => undefined,
    1000,
  )) as { content: Array<{ text: string }> };
  assert.equal(hidden.content[0]?.text.includes("gmail-trash"), false);
  assert.equal(hidden.content[0]?.text.includes("hello"), true);
  assert.equal("includeDeleted" in (seen[0] ?? {}), false);
  assert.equal(seen[0]?.query, "salary");

  const shown = (await dispatchCall(
    mailTool,
    clients,
    "mail.search_mail",
    { query: "salary", includeDeleted: true },
    () => undefined,
    1000,
    { hideDeleted: true },
  )) as { content: Array<{ text: string }> };
  assert.equal(shown.content[0]?.text.includes("gmail-trash"), true);
  assert.equal("includeDeleted" in (seen[1] ?? {}), false);
});

test("get_thread is filtered and get_message is not", async () => {
  const clients = new Map<string, ToolClient>([
    [
      "mail",
      {
        async callTool() {
          return mailResult();
        },
      },
    ],
  ]);
  const thread = (await dispatchCall(
    [{ key: "mail", label: "Mail", name: "get_thread", inputSchema: {} }],
    clients,
    "mail.get_thread",
    { id: "t1" },
    () => undefined,
    1000,
  )) as { structuredContent: { messages: Array<{ subject: string }> } };
  assert.deepEqual(
    thread.structuredContent.messages.map((message) => message.subject),
    ["keep"],
  );

  const message = (await dispatchCall(
    [{ key: "mail", label: "Mail", name: "get_message", inputSchema: {} }],
    clients,
    "mail.get_message",
    { id: "2" },
    () => undefined,
    1000,
  )) as { structuredContent: { messages: Array<{ subject: string }> } };
  assert.equal(message.structuredContent.messages.some((row) => row.subject === "drop-trash"), true);
});

test("hideDeleted false keeps trash in search results", async () => {
  const clients = new Map<string, ToolClient>([
    [
      "mail",
      {
        async callTool() {
          return mailResult();
        },
      },
    ],
  ]);
  const shown = (await dispatchCall(
    mailTool,
    clients,
    "mail.search_mail",
    { query: "x" },
    () => undefined,
    1000,
    { hideDeleted: false },
  )) as { content: Array<{ text: string }> };
  assert.equal(shown.content[0]?.text.includes("bin-mail"), true);
});

test("hideDeleted defaults on, the settings win, and 0 in the env turns it off", () => {
  assert.equal(parseOptions(null, {}).hideDeleted, true);
  assert.equal(parseOptions(null, { APPLEMAIL_REMOTE_HIDE_DELETED: "0" }).hideDeleted, false);
  assert.equal(parseOptions('{"hideDeleted": false}', { APPLEMAIL_REMOTE_HIDE_DELETED: "1" }).hideDeleted, false);
  const dir = mkdtempSync(join(tmpdir(), "remote-options-"));
  try {
    const path = join(dir, "config.json");
    patchRemoteSection("options", {}, (raw) => (raw.hideDeleted = false), { APPLEMAIL_CONFIG: path });
    const settings = readRemoteSettings({ APPLEMAIL_CONFIG: path });
    assert.equal(readOptions(settings, { APPLEMAIL_REMOTE_HIDE_DELETED: "1" }).hideDeleted, false);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).remote.options.hideDeleted, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
