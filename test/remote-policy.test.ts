//
//  remote-policy.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";

import { backendMode, childEnv, exposeTools, isWriteToolName, mailGrantFor, scrubEnv, selectTool } from "../src/remote/policy.ts";

const read = { readOnlyHint: true as const };

test("known read tools with a read-only hint are exposed", () => {
  for (const name of ["search_mail", "get_message", "list_calendars", "search_messages", "list_reminders"]) {
    const key = name === "list_calendars" ? "cal" : name === "search_messages" ? "msg" : name === "list_reminders" ? "reminders" : "mail";
    assert.equal(selectTool(key, { name, annotations: read }), true, name);
  }
});

test("write tools are withheld even when mislabelled read-only", () => {
  assert.equal(isWriteToolName("delete_all_events"), true);
  assert.equal(isWriteToolName("create_event"), true);
  assert.equal(isWriteToolName("send_message"), true);
  assert.equal(selectTool("cal", { name: "delete_all_events", annotations: read }), false);
  assert.equal(selectTool("cal", { name: "create_event", annotations: { readOnlyHint: false } }), false);
  assert.equal(selectTool("msg", { name: "send_message", annotations: read }), false);
  for (const name of ["search_notes", "get_note", "list_note_folders"]) {
    assert.equal(selectTool("notes", { name, annotations: read }), true, name);
  }
  assert.equal(selectTool("notes", { name: "create_note", annotations: read }), false);
});

test("a read tool without readOnlyHint is withheld", () => {
  assert.equal(selectTool("mail", { name: "search_mail" }), false);
});

test("an unknown read-only tool is withheld", () => {
  assert.equal(selectTool("mail", { name: "sneaky_read", annotations: read }), false);
});

test("exposeTools names what it withheld", () => {
  const result = exposeTools("mail", [
    { name: "search_mail", inputSchema: {}, annotations: read },
    { name: "delete_all_events", inputSchema: {}, annotations: read },
    { name: "search_mail", inputSchema: {} },
  ]);
  assert.deepEqual(result.exposed.map((tool) => tool.name), ["search_mail"]);
  assert.deepEqual(result.withheld, ["delete_all_events", "search_mail"]);
});

test("child env never receives secrets or write flags", () => {
  const env = scrubEnv({
    HOME: "/Users/michelstorms",
    PATH: "/opt/homebrew/bin",
    USER: "michelstorms",
    APPLEMAIL_REMOTE_TOKEN: "secret-token-value",
    APPLEMAIL_REMOTE_SECRET_PATH: "abc123abc123abcd",
    APPLECAL_ENABLE_WRITE: "1",
    APPLEMAIL_ENABLE_WRITE: "1",
    APPLEREMINDERS_ENABLE_WRITE: "1",
    AWS_SECRET_ACCESS_KEY: "nope",
  });
  assert.equal(env.HOME, "/Users/michelstorms");
  assert.equal(env.PATH, "/opt/homebrew/bin");
  const blob = JSON.stringify(env);
  assert.equal(blob.includes("secret-token"), false);
  assert.equal(blob.includes("ENABLE_WRITE"), false);
  assert.equal(blob.includes("AWS_"), false);
  assert.equal(Object.keys(env).some((key) => /WRITE/i.test(key)), false);
});

test("child env turns off AppleMailMCP's shared switch file, whatever the parent has (#16)", () => {
  assert.equal(scrubEnv({ HOME: "/Users/michelstorms" }).APPLEMAIL_CONFIG, "");
  // A path in the gateway's own env must not reach the backends either.
  assert.equal(scrubEnv({ HOME: "/Users/michelstorms", APPLEMAIL_CONFIG: "/tmp/on.json" }).APPLEMAIL_CONFIG, "");
});

test("mail write tools pass only with the matching remote grant, and never for another backend", () => {
  const writes = { readOnlyHint: false as const };
  const tools = [
    { name: "search_mail", annotations: read, inputSchema: {} },
    { name: "flag_message", annotations: writes, inputSchema: {} },
    { name: "move_to_trash", annotations: writes, inputSchema: {} },
    { name: "compose_draft", annotations: writes, inputSchema: {} },
  ];
  const none = exposeTools("mail", tools);
  assert.deepEqual(none.exposed.map((tool) => tool.name), ["search_mail"]);
  const write = exposeTools("mail", tools, { write: true, compose: false });
  assert.deepEqual(write.exposed.map((tool) => tool.name), ["search_mail", "flag_message", "move_to_trash"]);
  assert.deepEqual(write.withheld, ["compose_draft"]);
  const compose = exposeTools("mail", tools, { write: false, compose: true });
  assert.deepEqual(compose.exposed.map((tool) => tool.name), ["search_mail", "compose_draft"]);
  const elsewhere = exposeTools("cal", [{ name: "flag_message", annotations: writes, inputSchema: {} }], {
    write: true,
    compose: true,
  });
  assert.deepEqual(elsewhere.exposed, []);
  assert.equal(mailGrantFor("mail", "delete_message"), null);
});

test("only the mail child gets write flags, and only the ones granted", () => {
  const parent = { HOME: "/Users/x", PATH: "/bin", APPLEMAIL_ENABLE_WRITE: "1", APPLEMAIL_ENABLE_COMPOSE: "1" };
  assert.equal(childEnv("mail", parent).APPLEMAIL_ENABLE_WRITE, undefined);
  assert.equal(childEnv("mail", parent).APPLEMAIL_ENABLE_COMPOSE, undefined);
  const write = childEnv("mail", parent, { write: true, compose: false });
  assert.equal(write.APPLEMAIL_ENABLE_WRITE, "1");
  assert.equal(write.APPLEMAIL_ENABLE_COMPOSE, undefined);
  assert.equal(write.APPLEMAIL_CONFIG, "");
  const cal = childEnv("cal", parent, { write: true, compose: true });
  assert.equal(Object.keys(cal).some((key) => /ENABLE/.test(key)), false);
  assert.equal(backendMode("mail", { write: true, compose: true }), "write+compose");
  assert.equal(backendMode("mail", { write: false, compose: false }), "read");
  assert.equal(backendMode("cal", { write: true, compose: true }), "read");
});
