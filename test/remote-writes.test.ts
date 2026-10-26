//
//  remote-writes.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sanitizeAudit } from "../src/remote/audit.ts";
import { parseBridgeOutput, type BridgeRequest, type EventKitClient, type EventKitResult } from "../src/remote/eventkit.ts";
import type { ToolClient } from "../src/remote/dispatch.ts";
import { selectTool } from "../src/remote/policy.ts";
import { resolveWhen, zonedLocalToDate } from "../src/remote/when.ts";
import { readAliases, formatAmbiguous, formatTargetMiss } from "../src/remote/store-ids.ts";
import {
  dispatchDefaults,
  dispatchWrite,
  isGatewayWriteTool,
  listDefaultTools,
  listWriteTools,
} from "../src/remote/write-tools.ts";
import { routeCall } from "../src/remote/route.ts";
import { patchRemoteSection, readRemoteSettings } from "../src/remote/settings.ts";
import {
  assertCanEnable,
  DEFAULT_WRITES,
  matchesAllowlist,
  parseWrites,
  readWrites,
  setAllowlist,
  setWrite,
  WRITES_FALLBACK,
  type WriteConfig,
} from "../src/remote/writes.ts";

const read = { readOnlyHint: true as const };

function writes(partial: Partial<WriteConfig> = {}): WriteConfig {
  return {
    cal: false,
    reminders: false,
    mail: false,
    compose: false,
    calendars: [],
    lists: [],
    calendarsValid: true,
    listsValid: true,
    ...partial,
  };
}

function recorder(result?: EventKitResult | ((request: BridgeRequest) => EventKitResult)) {
  const calls: BridgeRequest[] = [];
  const client: EventKitClient = {
    async call(request) {
      calls.push(request);
      if (typeof result === "function") return result(request);
      return (
        result ?? {
          ok: true,
          id: "id-1",
          summary: request.title ?? "Item",
          calendar: request.calendar,
          list: request.list,
          completed: request.completed,
        }
      );
    },
  };
  return { calls, client };
}

function neverCalled(): EventKitClient {
  return {
    async call() {
      throw new Error("eventkit should not be called");
    },
  };
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? "";
}

test("write toggles default off and the environment cannot enable them", () => {
  assert.equal(DEFAULT_WRITES.cal, false);
  assert.equal(DEFAULT_WRITES.reminders, false);
  assert.deepEqual(parseWrites(null), { ...DEFAULT_WRITES, calendars: [], lists: [] });
  assert.equal(parseWrites('{"cal": true}').cal, true);
  assert.equal(parseWrites('{"cal": true}').reminders, false);
  // A writes section from before mail writes existed leaves them off.
  assert.equal(parseWrites('{"cal": true}').mail, false);
  assert.equal(parseWrites('{"cal": true}').compose, false);
  assert.equal(parseWrites('{"mail": "yes", "compose": 1}').mail, false);
  assert.equal(parseWrites('{"mail": "yes", "compose": 1}').compose, false);
  assert.equal(parseWrites('{"cal": "yes"}').cal, false);
  assert.deepEqual(listWriteTools(DEFAULT_WRITES), []);
  // The local switches and any write-looking variable change nothing: only the remote settings count.
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { APPLECAL_ENABLE_WRITE: "1", APPLEREM_ENABLE_WRITE: "1", APPLEMAIL_REMOTE_WRITE_CAL: "1" });
    assert.deepEqual(parseWrites(null), { ...DEFAULT_WRITES, calendars: [], lists: [] });
    assert.deepEqual(listWriteTools(parseWrites("{}")), []);
  } finally {
    for (const key of ["APPLECAL_ENABLE_WRITE", "APPLEREM_ENABLE_WRITE", "APPLEMAIL_REMOTE_WRITE_CAL"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("a corrupt allowlist fails closed and hides that source", () => {
  const parsed = parseWrites('{"cal": true, "reminders": true, "calendars": "Home", "lists": []}');
  assert.equal(parsed.cal, true);
  assert.equal(parsed.calendarsValid, false);
  assert.equal(parsed.listsValid, true);
  const names = listWriteTools(parsed).map((tool) => tool.name);
  assert.deepEqual(names, ["reminders.create_reminder", "reminders.update_reminder", "reminders.delete_reminder"]);
});

test("a call to a hidden write tool is refused before EventKit, and audited as allowlist_invalid or toggle_off", async () => {
  const events: Record<string, unknown>[] = [];
  const corrupt = parseWrites('{"cal": true, "calendars": "Home"}');
  const refused = (await dispatchWrite(corrupt, neverCalled(), "cal.create_event", { title: "x", start: "2026-11-01" }, (event) => events.push(event), () => [])) as { isError?: boolean };
  assert.equal(refused.isError, true);
  const off = (await dispatchWrite(DEFAULT_WRITES, neverCalled(), "reminders.create_reminder", { title: "x" }, (event) => events.push(event), () => [])) as { isError?: boolean };
  assert.equal(off.isError, true);
  assert.deepEqual(events.filter((event) => event.event === "write_denied").map((event) => event.reason), ["allowlist_invalid", "toggle_off"]);
});

test("the writes section round-trips and mail cannot be given a write switch", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-writes-"));
  const path = join(dir, "config.json");
  const env = { APPLEMAIL_CONFIG: path };
  try {
    const next = setAllowlist(setWrite(DEFAULT_WRITES, "calendar", true), "cal", ["Home", "Work"]);
    patchRemoteSection("writes", { ...WRITES_FALLBACK }, (raw) => {
      Object.assign(raw, { cal: next.cal, reminders: next.reminders, calendars: next.calendars, lists: next.lists });
    }, env);
    const stored = readWrites(readRemoteSettings(env));
    assert.equal(stored.cal, true);
    assert.equal(stored.reminders, false);
    assert.deepEqual(stored.calendars, ["Home", "Work"]);
    assert.equal(readFileSync(path, "utf8").includes("token"), false);
    assert.equal(setWrite(stored, "mail", true).mail, true);
    assert.equal(setWrite(stored, "draft", true).compose, true);
    assert.throws(() => setWrite(stored, "messages", true), /Messages stays read-only/);
    assert.throws(() => setAllowlist(stored, "mail", ["Inbox"]), /no allowlist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("turning a write off does not turn a corrupt allowlist into every calendar", () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-writes-"));
  const path = join(dir, "config.json");
  const env = { APPLEMAIL_CONFIG: path };
  try {
    writeFileSync(path, '{"remote":{"writes":{"cal":true,"calendars":"Home","reminders":false,"lists":[]}}}\n');
    assert.throws(() => assertCanEnable(readWrites(readRemoteSettings(env)), "cal"), /invalid/);
    const raw = patchRemoteSection("writes", { ...WRITES_FALLBACK }, (record) => {
      record.cal = false;
    }, env);
    assert.equal(raw.calendars, "Home");
    const stored = readWrites(readRemoteSettings(env));
    assert.equal(stored.cal, false);
    assert.equal(stored.calendarsValid, false);
    assert.deepEqual(listWriteTools(stored), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("write tools are listed only for the source whose toggle is on", () => {
  const calOnly = listWriteTools(writes({ cal: true }));
  assert.deepEqual(
    calOnly.map((tool) => tool.name),
    ["cal.create_event", "cal.update_event", "cal.delete_event"],
  );
  assert.equal(calOnly.every((tool) => tool.annotations.readOnlyHint === false), true);
  assert.equal(calOnly.find((tool) => tool.name === "cal.delete_event")?.annotations.destructiveHint, true);
  const remindersOnly = listWriteTools(writes({ reminders: true })).map((tool) => tool.name);
  assert.deepEqual(remindersOnly, [
    "reminders.create_reminder",
    "reminders.update_reminder",
    "reminders.delete_reminder",
  ]);
  assert.equal(isGatewayWriteTool("mail.send_message"), false);
  assert.equal(isGatewayWriteTool("cal.search_events"), false);
  assert.equal(selectTool("cal", { name: "create_event", annotations: read }), false);
});

test("a switched-off write tool is not forwarded to the read backend", async () => {
  let readCalled = false;
  const result = await routeCall({
    name: "cal.create_event",
    args: { title: "Dentist", start: "2026-10-20T15:00:00", end: "2026-10-20T16:00:00", timeZone: "UTC" },
    writes: DEFAULT_WRITES,
    eventkit: neverCalled(),
    exposed: [{ key: "cal", label: "Calendar", name: "search_events", inputSchema: {} }],
    clients: new Map<string, ToolClient>([
      [
        "cal",
        {
          async callTool() {
            readCalled = true;
            return { content: [{ type: "text", text: "nope" }] };
          },
        },
      ],
    ]),
    audit: () => undefined,
    timeoutMs: 1000,
  });
  assert.equal(readCalled, false);
  assert.equal((result as { isError?: boolean }).isError, true);
  assert.match(textOf(result), /Calendar write is off/);
});

test("an enabled write does not steal a read call", async () => {
  let readCalled = false;
  const { client } = recorder();
  const result = await routeCall({
    name: "cal.search_events",
    args: { query: "dentist" },
    writes: writes({ cal: true, reminders: true }),
    eventkit: client,
    exposed: [{ key: "cal", label: "Calendar", name: "search_events", inputSchema: {} }],
    clients: new Map<string, ToolClient>([
      [
        "cal",
        {
          async callTool() {
            readCalled = true;
            return { content: [{ type: "text", text: "two events" }] };
          },
        },
      ],
    ]),
    audit: () => undefined,
    timeoutMs: 1000,
  });
  assert.equal(readCalled, true);
  assert.match(textOf(result), /two events/);
});

test("create_event validates dates, zones, and alarms before EventKit", async () => {
  const events: Record<string, unknown>[] = [];
  const missing = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "cal.create_event",
    { start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z" },
    (event) => events.push(event),
  );
  assert.match(textOf(missing), /title/);
  assert.equal(events.at(-1)?.reason, "invalid");

  const order = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "cal.create_event",
    { title: "Late", start: "2026-10-20T16:00:00Z", end: "2026-10-20T15:00:00Z" },
    () => undefined,
  );
  assert.match(textOf(order), /end must be after the start/);

  const zone = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "cal.create_event",
    { title: "Late", start: "2026-10-20T15:00:00", end: "2026-10-20T16:00:00", timeZone: "Not/AZone" },
    () => undefined,
  );
  assert.match(textOf(zone), /IANA/);

  const alarms = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "cal.create_event",
    { title: "Late", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z", alarms: [15.5] },
    () => undefined,
  );
  assert.match(textOf(alarms), /whole minutes/);

  const day = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "cal.create_event",
    { title: "Offsite", start: "2026-02-31", allDay: true },
    () => undefined,
  );
  assert.match(textOf(day), /not a date/);
});

test("create_event reaches EventKit when the toggle is on and logs id plus summary, not notes", async () => {
  const { calls, client } = recorder();
  const events: Record<string, unknown>[] = [];
  const result = await dispatchWrite(
    writes({ cal: true }),
    client,
    "cal.create_event",
    {
      title: "Dentist",
      start: "2026-10-20T15:00:00",
      end: "2026-10-20T16:00:00",
      timeZone: "Europe/Brussels",
      location: "Main street",
      notes: "super-secret-note-xyz",
      alarms: [30],
    },
    (event) => events.push(event),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.op, "create_event");
  assert.equal(calls[0]?.allDay, false);
  assert.equal(calls[0]?.start, "2026-10-20T13:00:00.000Z");
  assert.equal(calls[0]?.end, "2026-10-20T14:00:00.000Z");
  assert.deepEqual(calls[0]?.alarms, [30]);
  assert.equal(calls[0]?.notes, "super-secret-note-xyz");
  assert.deepEqual(calls[0]?.allow, []);
  assert.match(textOf(result), /id-1/);
  assert.equal(textOf(result).includes("super-secret-note-xyz"), false);
  const blob = JSON.stringify(events);
  assert.equal(blob.includes("super-secret-note-xyz"), false);
  assert.equal(blob.includes("Main street"), false);
  assert.equal(events.some((event) => event.event === "write" && event.tool === "create_event" && event.targetId === "id-1"), true);
  assert.match(String(events.find((event) => event.event === "write")?.summary), /Dentist/);
});

test("all-day create uses an exclusive end date", async () => {
  const { calls, client } = recorder();
  await dispatchWrite(
    writes({ cal: true }),
    client,
    "cal.create_event",
    { title: "Offsite", start: "2026-10-20", allDay: true },
    () => undefined,
  );
  assert.equal(calls[0]?.allDay, true);
  assert.equal(calls[0]?.start, "2026-10-20");
  assert.equal(calls[0]?.end, "2026-10-21");
});

test("the calendar allowlist gates create and is passed through on update and delete", async () => {
  assert.equal(matchesAllowlist([], "Anything"), true);
  assert.equal(matchesAllowlist(["Home"], "home"), true);
  assert.equal(matchesAllowlist(["Home"], "Work"), false);

  const blocked = recorder();
  const denied = await dispatchWrite(
    writes({ cal: true, calendars: ["Home", "Work"] }),
    blocked.client,
    "cal.create_event",
    { title: "Secret", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z", calendar: "Gym" },
    () => undefined,
  );
  assert.equal(blocked.calls.length, 0);
  assert.match(textOf(denied), /not on the write allowlist/);

  const missing = recorder();
  await dispatchWrite(
    writes({ cal: true, calendars: ["Home", "Work"] }),
    missing.client,
    "cal.create_event",
    { title: "Secret", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z" },
    () => undefined,
  );
  assert.equal(missing.calls[0]?.calendar, undefined);
  assert.deepEqual(missing.calls[0]?.allow, ["Home", "Work"]);

  const only = recorder();
  await dispatchWrite(
    writes({ cal: true, calendars: ["Home"] }),
    only.client,
    "cal.create_event",
    { title: "Cut", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z" },
    () => undefined,
  );
  assert.equal(only.calls[0]?.calendar, undefined);
  assert.deepEqual(only.calls[0]?.allow, ["Home"]);

  const cased = recorder();
  await dispatchWrite(
    writes({ cal: true, calendars: ["Home"] }),
    cased.client,
    "cal.create_event",
    { title: "Cut", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z", calendar: "home" },
    () => undefined,
  );
  assert.equal(cased.calls.length, 1);

  const updated = recorder(() => ({ ok: false, error: "not_allowlisted", message: "Gym is not on the write allowlist." }));
  const update = await dispatchWrite(
    writes({ cal: true, calendars: ["Home"] }),
    updated.client,
    "cal.update_event",
    { id: "evt-9", title: "Moved" },
    () => undefined,
  );
  assert.deepEqual(updated.calls[0]?.allow, ["Home"]);
  assert.match(textOf(update), /not on the write allowlist/);

  const removed = recorder();
  await dispatchWrite(
    writes({ cal: true, calendars: ["Home"] }),
    removed.client,
    "cal.delete_event",
    { id: "evt-9", span: "future", occurrence: "2026-10-20T15:00:00Z" },
    () => undefined,
  );
  assert.equal(removed.calls[0]?.span, "future");
  assert.equal(removed.calls[0]?.id, "evt-9");
  assert.deepEqual(removed.calls[0]?.allow, ["Home"]);
});

test("delete_event requires this or future and update requires a field", async () => {
  const noSpan = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "cal.delete_event",
    { id: "evt-1" },
    () => undefined,
  );
  assert.match(textOf(noSpan), /this/);
  assert.match(textOf(noSpan), /future/);

  const badSpan = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "cal.delete_event",
    { id: "evt-1", span: "all" },
    () => undefined,
  );
  assert.match(textOf(badSpan), /this/);

  const noField = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "cal.update_event",
    { id: "evt-1" },
    () => undefined,
  );
  assert.match(textOf(noField), /at least one field/);

  const { calls, client } = recorder();
  await dispatchWrite(writes({ cal: true }), client, "cal.delete_event", { id: "evt-1", span: "this" }, () => undefined);
  assert.equal(calls[0]?.span, "this");
});

test("reminder writes are independent, including complete and the list allowlist", async () => {
  assert.deepEqual(listWriteTools(writes({ cal: true })).some((tool) => tool.name.startsWith("reminders.")), false);

  const off = await dispatchWrite(
    writes({ cal: true }),
    neverCalled(),
    "reminders.create_reminder",
    { title: "Milk" },
    () => undefined,
  );
  assert.match(textOf(off), /Reminders write is off/);

  const badPriority = await dispatchWrite(
    writes({ reminders: true }),
    neverCalled(),
    "reminders.create_reminder",
    { title: "Milk", priority: "urgent" },
    () => undefined,
  );
  assert.match(textOf(badPriority), /priority/);

  const created = recorder();
  await dispatchWrite(
    writes({ reminders: true, lists: ["Groceries"] }),
    created.client,
    "reminders.create_reminder",
    { title: "Milk", due: "2026-10-21", priority: "high", notes: "oat" },
    () => undefined,
  );
  assert.equal(created.calls[0]?.list, undefined);
  assert.equal(created.calls[0]?.priority, 1);
  assert.equal(created.calls[0]?.due, "2026-10-21");
  assert.equal(created.calls[0]?.dueDateOnly, true);
  assert.deepEqual(created.calls[0]?.allow, ["Groceries"]);

  const otherList = await dispatchWrite(
    writes({ reminders: true, lists: ["Groceries"] }),
    neverCalled(),
    "reminders.create_reminder",
    { title: "Milk", list: "Secret" },
    () => undefined,
  );
  assert.match(textOf(otherList), /not on the write allowlist/);

  const completed = recorder();
  const result = await dispatchWrite(
    writes({ reminders: true }),
    completed.client,
    "reminders.update_reminder",
    { id: "rem-4", completed: true },
    () => undefined,
  );
  assert.equal(completed.calls[0]?.completed, true);
  assert.match(textOf(result), /complete/i);

  const stringBool = await dispatchWrite(
    writes({ reminders: true }),
    neverCalled(),
    "reminders.update_reminder",
    { id: "rem-4", completed: "true" },
    () => undefined,
  );
  assert.match(textOf(stringBool), /boolean/);

  const cleared = recorder();
  await dispatchWrite(
    writes({ reminders: true }),
    cleared.client,
    "reminders.update_reminder",
    { id: "rem-4", due: null },
    () => undefined,
  );
  assert.equal(cleared.calls[0]?.clearDue, true);

  const removed = recorder();
  await dispatchWrite(writes({ reminders: true }), removed.client, "reminders.delete_reminder", { id: "rem-4" }, () => undefined);
  assert.equal(removed.calls[0]?.op, "delete_reminder");
  assert.equal(removed.calls[0]?.id, "rem-4");
});

test("a TCC denial from EventKit is returned and audited", async () => {
  const events: Record<string, unknown>[] = [];
  const { client } = recorder({
    ok: false,
    error: "tcc_denied",
    message:
      "Calendars access was denied by macOS privacy (TCC). Open System Settings → Privacy & Security → Calendars and allow Full Access for applemail-eventkit.",
  });
  const result = await dispatchWrite(
    writes({ cal: true }),
    client,
    "cal.create_event",
    { title: "Dentist", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z" },
    (event) => events.push(event),
  );
  assert.match(textOf(result), /TCC/);
  assert.match(textOf(result), /Full Access/);
  assert.equal(events.at(-1)?.event, "write_denied");
  assert.equal(events.at(-1)?.reason, "tcc_denied");
  assert.equal(events.at(-1)?.targetId, undefined);
  assert.equal(events.at(-1)?.summary, "Dentist");
});

test("helper output maps TCC, success, and garbage", () => {
  const denied = parseBridgeOutput(
    '{"ok":false,"error":"tcc_denied","message":"Reminders access was denied by macOS privacy (TCC)."}',
  );
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.error, "tcc_denied");
  const ok = parseBridgeOutput('{"ok":true,"id":"abc","summary":"Dentist","calendar":"Home"}\n');
  assert.deepEqual(ok, { ok: true, id: "abc", summary: "Dentist", calendar: "Home" });
  const junk = parseBridgeOutput("not json");
  assert.equal(junk.ok, false);
});

test("audit keeps the write summary and drops notes", () => {
  const clean = sanitizeAudit({
    event: "write",
    tool: "create_event",
    targetId: "evt-1",
    summary: "Dentist",
    notes: "super-secret-note-xyz",
    span: "this",
  });
  assert.equal(clean.summary, "Dentist");
  assert.equal(clean.targetId, "evt-1");
  assert.equal(JSON.stringify(clean).includes("super-secret-note-xyz"), false);
});

test("omitting completed does not mark a reminder incomplete", async () => {
  const { calls, client } = recorder({
    ok: true,
    id: "rem-4",
    summary: "Milk",
    list: "Home",
    completed: false,
  });
  const notesOnly = await dispatchWrite(
    writes({ reminders: true }),
    client,
    "reminders.update_reminder",
    { id: "rem-4", notes: "bring the bag" },
    () => undefined,
  );
  assert.equal(calls[0]?.completed, undefined);
  assert.equal(calls[0]?.notes, "bring the bag");
  assert.equal(textOf(notesOnly).includes("incomplete"), false);
  assert.equal(textOf(notesOnly).includes("complete"), false);
  assert.match(textOf(notesOnly), /Updated reminder "Milk"/);

  const reopened = recorder({ ok: true, id: "rem-4", summary: "Milk", list: "Home", completed: false });
  const result = await dispatchWrite(
    writes({ reminders: true }),
    reopened.client,
    "reminders.update_reminder",
    { id: "rem-4", completed: false },
    () => undefined,
  );
  assert.equal(reopened.calls[0]?.completed, false);
  assert.match(textOf(result), /Marked incomplete/);
});

test("an empty alarms array is sent and an omitted one is not", async () => {
  const cleared = recorder();
  await dispatchWrite(
    writes({ cal: true }),
    cleared.client,
    "cal.create_event",
    { title: "Quiet", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z", alarms: [] },
    () => undefined,
  );
  assert.deepEqual(cleared.calls[0]?.alarms, []);

  const omitted = recorder();
  await dispatchWrite(
    writes({ cal: true }),
    omitted.client,
    "cal.create_event",
    { title: "Quiet", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z" },
    () => undefined,
  );
  assert.equal(omitted.calls[0]?.alarms, undefined);
});

test("create names the calendar or list EventKit actually used", async () => {
  const event = recorder({ ok: true, id: "evt-1", summary: "Dentist", calendar: "Home" });
  const created = await dispatchWrite(
    writes({ cal: true }),
    event.client,
    "cal.create_event",
    { title: "Dentist", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z" },
    () => undefined,
  );
  assert.equal(event.calls[0]?.calendar, undefined);
  assert.match(textOf(created), /in calendar Home/);

  const reminder = recorder({ ok: true, id: "rem-1", summary: "Milk", list: "Groceries" });
  const made = await dispatchWrite(
    writes({ reminders: true }),
    reminder.client,
    "reminders.create_reminder",
    { title: "Milk" },
    () => undefined,
  );
  assert.equal(reminder.calls[0]?.list, undefined);
  assert.match(textOf(made), /in list Groceries/);
});

test("a missing list is explained with the writable EventKit lists", async () => {
  const { client } = recorder({
    ok: false,
    error: "not_found",
    message: 'No reminder list matches "3C8C2A71-84BF-4C87-8EFD-BB4827650D15".',
    miss: "none",
    choices: [
      { title: "Home", id: "EK-HOME", source: "iCloud" },
      { title: "Work", id: "EK-WORK", source: "iCloud" },
    ],
  });
  const result = await dispatchWrite(
    writes({ reminders: true }),
    client,
    "reminders.create_reminder",
    { title: "Milk", list: "3C8C2A71-84BF-4C87-8EFD-BB4827650D15" },
    () => undefined,
  );
  const text = textOf(result);
  assert.match(text, /No reminder list matches "3C8C2A71-84BF-4C87-8EFD-BB4827650D15"/);
  assert.match(text, /Home \[id EK-HOME, iCloud\]/);
  assert.match(text, /Work \[id EK-WORK, iCloud\]/);
  assert.match(text, /On My Mac/);
  assert.match(formatAmbiguous("calendar", "Home", [{ title: "Home", id: "A" }, { title: "Home", id: "B" }]), /Pass an EventKit id/);
  assert.match(formatTargetMiss("reminder list", "Reminders", []), /no writable reminder lists/);
});

test("read-tool ids are sent to EventKit as aliases, except a local list name", async () => {
  const lookup = (needle: string, kind: string) => {
    if (kind === "list" && needle === "3C8C2A71-84BF-4C87-8EFD-BB4827650D15") return ["Home"];
    if (kind === "list" && needle === "LOCAL-LIST") return [];
    if (kind === "reminder" && needle === "REM-CK") return ["REM-EXT"];
    if (kind === "event" && needle === "ITEM-UUID") return ["ICS-UID"];
    return [];
  };
  const created = recorder();
  await dispatchWrite(
    writes({ reminders: true }),
    created.client,
    "reminders.create_reminder",
    { title: "Milk", list: "3C8C2A71-84BF-4C87-8EFD-BB4827650D15" },
    () => undefined,
    lookup,
  );
  assert.deepEqual(created.calls[0]?.aliases, ["Home"]);

  const updated = recorder();
  await dispatchWrite(
    writes({ reminders: true }),
    updated.client,
    "reminders.update_reminder",
    { id: "REM-CK", notes: "later" },
    () => undefined,
    lookup,
  );
  assert.deepEqual(updated.calls[0]?.aliases, ["REM-EXT"]);
  assert.equal(updated.calls[0]?.completed, undefined);

  const event = recorder();
  await dispatchWrite(
    writes({ cal: true }),
    event.client,
    "cal.update_event",
    { id: "ITEM-UUID", title: "Moved" },
    () => undefined,
    lookup,
  );
  assert.deepEqual(event.calls[0]?.aliases, ["ICS-UID"]);
});

test("get_defaults is a read tool for whichever source is exposed", async () => {
  assert.deepEqual(listDefaultTools([]), []);
  assert.deepEqual(
    listDefaultTools(["cal"]).map((tool) => tool.name),
    ["cal.get_defaults"],
  );
  assert.equal(listDefaultTools(["cal", "reminders"]).every((tool) => tool.annotations.readOnlyHint), true);

  const exposed = [
    { key: "cal", label: "Calendar", name: "list_calendars", inputSchema: {} },
    { key: "reminders", label: "Reminders", name: "list_reminder_lists", inputSchema: {} },
  ];
  const events: Record<string, unknown>[] = [];
  const cal = recorder({ ok: true, id: "EK-HOME", summary: "Home", calendar: "Home", source: "iCloud" });
  const calendar = await dispatchDefaults("cal.get_defaults", exposed, cal.client, (event) => events.push(event));
  assert.equal(cal.calls[0]?.op, "defaults");
  assert.equal(cal.calls[0]?.entity, "event");
  assert.match(textOf(calendar), /Default calendar is Home \(id EK-HOME, iCloud\)/);

  const lists = recorder({ ok: true, id: "EK-LIST", summary: "Groceries", list: "Groceries" });
  const list = await dispatchDefaults("reminders.get_defaults", exposed, lists.client, () => undefined);
  assert.equal(lists.calls[0]?.entity, "reminder");
  assert.match(textOf(list), /Default reminder list is Groceries \(id EK-LIST\)/);

  let readCalled = false;
  const routed = await routeCall({
    name: "cal.get_defaults",
    args: {},
    writes: writes(),
    eventkit: cal.client,
    exposed,
    clients: new Map([
      [
        "cal",
        {
          async callTool() {
            readCalled = true;
            return { content: [{ type: "text", text: "backend" }] };
          },
        },
      ],
    ]),
    audit: () => undefined,
    timeoutMs: 1000,
  });
  assert.equal(readCalled, false);
  assert.match(textOf(routed), /Default calendar is Home/);

  const hidden = await dispatchDefaults("cal.get_defaults", [], neverCalled(), () => undefined);
  assert.match(textOf(hidden), /Unknown tool/);
  assert.equal(events.some((event) => event.event === "call" && event.tool === "get_defaults"), true);
});

test("a refused default calendar names the allowlist", async () => {
  const { client } = recorder({
    ok: false,
    error: "not_allowlisted",
    message: 'The default calendar "Work" (id EK-WORK) is not on the write allowlist (Home). Name a calendar that is allowed.',
  });
  const result = await dispatchWrite(
    writes({ cal: true, calendars: ["Home"] }),
    client,
    "cal.create_event",
    { title: "Dentist", start: "2026-10-20T15:00:00Z", end: "2026-10-20T16:00:00Z" },
    () => undefined,
  );
  assert.match(textOf(result), /default calendar "Work"/);
  assert.match(textOf(result), /not on the write allowlist \(Home\)/);
});

test("wall times convert in the named zone and reject a daylight-saving gap", () => {
  const brussels = zonedLocalToDate("2026-10-20T15:00:00", "Europe/Brussels");
  assert.equal(brussels?.toISOString(), "2026-10-20T13:00:00.000Z");
  const york = zonedLocalToDate("2026-01-15T09:00:00", "America/New_York");
  assert.equal(york?.toISOString(), "2026-01-15T14:00:00.000Z");
  assert.equal(zonedLocalToDate("2026-03-08T02:30:00", "America/New_York"), null);
  const allDay = resolveWhen({ start: "2026-10-20", allDay: true }, "UTC");
  assert.equal(allDay.ok, true);
  if (allDay.ok) assert.equal(allDay.end, "2026-10-21");
});
