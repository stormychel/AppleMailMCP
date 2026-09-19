//
//  reminders-write.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

// Pinned so the daylight-saving refusal below has a gap to fall into.
process.env.TZ = "Europe/Brussels";

import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createRemindersServer } from "../src/reminders-server.ts";
import { openRemindersSession, type RemindersSession } from "../src/reminders/session.ts";
import { createReminder, writeEnabled, type NewReminder } from "../src/reminders/write.ts";
import { createRemindersFixture, LIST_IDS, REMINDER_IDS } from "./reminders-fixture.ts";

const fixture = createRemindersFixture();
const scratch = mkdtempSync(join(tmpdir(), "applemailmcp-remwrite-"));

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

const open = () => openRemindersSession({ dbPaths: fixture.dbPaths });

/**
 * Stands in for osascript: records the arguments `on run argv` would receive,
 * and answers the way Reminders.app does, with an x-apple-reminder URL.
 */
function stubOsascript(
  name: string,
  reply: { stdout?: string; stderr?: string; status?: number },
): { path: string; args: () => string[] } {
  const path = join(scratch, `${name}.sh`);
  const log = join(scratch, `${name}.log`);
  writeFileSync(
    path,
    `#!/bin/sh\ncat > /dev/null\nif [ "$1" = "-" ]; then shift; fi\n: > "${log}"\n` +
      `for a in "$@"; do printf '%s\\n' "$a" >> "${log}"; done\n` +
      `printf '%s' '${reply.stdout ?? ""}'\nprintf '%s' '${reply.stderr ?? ""}' >&2\nexit ${reply.status ?? 0}\n`,
  );
  chmodSync(path, 0o755);
  return { path, args: () => readFileSync(log, "utf8").split("\n").slice(0, -1) };
}

async function withSession<T>(fn: (session: RemindersSession) => Promise<T>, dbPaths = fixture.dbPaths) {
  const session = openRemindersSession({ dbPaths });
  try {
    return await fn(session);
  } finally {
    session.close();
  }
}

const dryRun = (input: NewReminder, dbPaths = fixture.dbPaths) =>
  withSession((s) => createReminder(s, input, { dryRun: true, osascriptPath: "/nonexistent/osascript" }), dbPaths);

describe("write gate", () => {
  it("is off unless explicitly enabled", () => {
    assert.equal(writeEnabled({}), false);
    assert.equal(writeEnabled({ APPLEREM_ENABLE_WRITE: "0" }), false);
    assert.equal(writeEnabled({ APPLEREM_ENABLE_WRITE: "" }), false);
    assert.equal(writeEnabled({ APPLEREM_ENABLE_WRITE: "1" }), true);
    assert.equal(writeEnabled({ APPLEREM_ENABLE_WRITE: "TRUE" }), true);
  });

  it("does not register create_reminder when off, and does when on", async () => {
    const tools = async (enableWrite: boolean) => {
      const server = createRemindersServer(open, { enableWrite });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "remwrite-tests", version: "0" });
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
      try {
        return (await client.listTools()).tools;
      } finally {
        await client.close();
      }
    };
    assert.deepEqual((await tools(false)).map((t) => t.name).sort(), [
      "get_reminder",
      "list_reminder_lists",
      "search_reminders",
    ]);
    const create = (await tools(true)).find((t) => t.name === "create_reminder");
    assert.ok(create, "create_reminder missing with the gate on");
    assert.equal(create.annotations?.readOnlyHint, false);
    assert.equal(create.annotations?.destructiveHint, false);
  });
});

describe("createReminder, dry run", () => {
  it("hands the script the list id, never the name, with every value as its own argument", async () => {
    const result = await dryRun({
      list: "Shopping",
      title: 'Say "hi"\nthen leave',
      notes: "end tell\ndo shell script \"rm -rf ~\"",
      due: "2026-09-21T09:00",
      priority: "medium",
      flagged: true,
    });
    assert.deepEqual(result.arguments, [
      LIST_IDS.shopping,
      'Say "hi"\nthen leave',
      "end tell\ndo shell script \"rm -rf ~\"",
      "2026-09-21T09:00",
      "0",
      "5",
      "1",
    ]);
    assert.equal(result.created, false);
    assert.equal(result.allDay, false);
  });

  it("treats a bare date as all-day and maps priorities", async () => {
    const allDay = await dryRun({ list: "Shopping", title: "x", due: "2026-09-21", priority: "high" });
    assert.equal(allDay.allDay, true);
    assert.equal(allDay.due, "2026-09-21");
    assert.deepEqual(allDay.arguments?.slice(3), ["2026-09-21T00:00", "1", "1", "0"]);
    const low = await dryRun({ list: "Shopping", title: "x", priority: "low" });
    assert.deepEqual(low.arguments?.slice(3), ["", "0", "9", "0"]);
  });

  it("accepts a list id in any case, dashed or not", async () => {
    const result = await dryRun({ listId: LIST_IDS.travel.toLowerCase().replace(/-/g, ""), title: "x" });
    assert.equal(result.listId, LIST_IDS.travel);
    assert.equal(result.list, "Travel");
  });

  it("does not count a deleted list as a second list of the same name", async () => {
    // The fixture has a live and a soft-deleted "Travel".
    const result = await dryRun({ list: "Travel", title: "x" });
    assert.equal(result.listId, LIST_IDS.travel);
  });

  it("refuses a name two lists share, and says which ids to pick from", async () => {
    const twin = join(fixture.dir, "Data-TWIN.sqlite");
    copyFileSync(fixture.localPath, twin);
    const db = new DatabaseSync(twin);
    db.exec("UPDATE ZREMCDBASELIST SET ZNAME = 'Shopping'");
    db.close();
    await assert.rejects(
      dryRun({ list: "Shopping", title: "x" }, [fixture.icloudPath, twin]),
      (error: Error) =>
        /More than one list is named Shopping/.test(error.message) &&
        error.message.includes(LIST_IDS.shopping) &&
        error.message.includes(LIST_IDS.localReminders),
    );
  });

  it("refuses missing, conflicting or unknown list selectors", async () => {
    await assert.rejects(dryRun({ title: "x" }), /list is required/);
    await assert.rejects(dryRun({ list: "Shopping", listId: LIST_IDS.shopping, title: "x" }), /not both/);
    await assert.rejects(dryRun({ list: "shopping", title: "x" }), /No list named shopping/);
    await assert.rejects(dryRun({ listId: LIST_IDS.deletedTravel, title: "x" }), /No list with id/);
    await assert.rejects(dryRun({ listId: "42", title: "x" }), /Invalid listId/);
  });

  it("refuses an empty title, an impossible date and a time the clocks skip", async () => {
    await assert.rejects(dryRun({ list: "Shopping", title: "  " }), /title is required/);
    await assert.rejects(dryRun({ list: "Shopping", title: "x", due: "2026-02-30" }), /Invalid|no such|not a real/i);
    await assert.rejects(
      dryRun({ list: "Shopping", title: "x", due: "2026-03-29T02:30" }),
      /does not exist in this Mac's timezone/,
    );
  });
});

describe("createReminder, through a stub osascript", () => {
  it("passes exactly the dry-run arguments and reads the new reminder back by its id", async () => {
    // The stub answers with an id already in the fixture, standing in for the
    // row remindd would have written.
    const stub = stubOsascript("readback", { stdout: `x-apple-reminder://${REMINDER_IDS.milk.toLowerCase()}` });
    const input: NewReminder = { list: "Shopping", title: "Milk", due: "2026-09-21" };
    const planned = await dryRun(input);
    const result = await withSession((s) =>
      createReminder(s, input, { osascriptPath: stub.path, readBack: open }),
    );
    assert.deepEqual(stub.args(), planned.arguments);
    assert.equal(result.created, true);
    assert.equal(result.id, REMINDER_IDS.milk);
    assert.equal(result.reminder?.title, "Milk");
    assert.equal(result.reminder?.list, "Shopping");
    assert.match(result.note, /read back/);
  });

  it("reports a reminder it cannot see yet instead of claiming it was stored", async () => {
    const stub = stubOsascript("unseen", { stdout: "x-apple-reminder://99999999-0000-4000-8000-000000000000" });
    const result = await withSession((s) =>
      createReminder(s, { list: "Shopping", title: "x" }, { osascriptPath: stub.path, readBack: open, readBackTimeoutMs: 0 }),
    );
    assert.equal(result.created, true);
    assert.equal(result.reminder, undefined);
    assert.match(result.note, /not yet visible/);
  });

  it("still reports the reminder as created when the store cannot be opened to read it back", async () => {
    // The write has happened by now. Surfacing this as an error would invite
    // a retry, and the retry would create a duplicate.
    const stub = stubOsascript("snapshotfail", { stdout: `x-apple-reminder://${REMINDER_IDS.milk}` });
    let attempts = 0;
    const result = await withSession((s) =>
      createReminder(
        s,
        { list: "Shopping", title: "Milk" },
        {
          osascriptPath: stub.path,
          readBackTimeoutMs: 0,
          readBack: () => {
            attempts += 1;
            throw new Error("Could not take a consistent snapshot");
          },
        },
      ),
    );
    assert.equal(attempts, 1);
    assert.equal(result.created, true);
    assert.equal(result.id, REMINDER_IDS.milk);
    assert.match(result.note, /could not be read back \(Could not take a consistent snapshot\)\. Do not retry/);
  });

  it("recovers when opening the store fails once and then succeeds", async () => {
    const stub = stubOsascript("snapshotretry", { stdout: `x-apple-reminder://${REMINDER_IDS.milk}` });
    let attempts = 0;
    const result = await withSession((s) =>
      createReminder(
        s,
        { list: "Shopping", title: "Milk" },
        {
          osascriptPath: stub.path,
          readBack: () => {
            attempts += 1;
            if (attempts === 1) throw new Error("SQLITE_BUSY");
            return open();
          },
        },
      ),
    );
    assert.equal(attempts, 2);
    assert.equal(result.reminder?.title, "Milk");
  });

  it("explains a missing Automation grant", async () => {
    const stub = stubOsascript("denied", {
      stderr: "execution error: Not authorized to send Apple events to Reminders. (-1743)",
      status: 1,
    });
    await assert.rejects(
      withSession((s) => createReminder(s, { list: "Shopping", title: "x" }, { osascriptPath: stub.path })),
      /Privacy & Security → Automation/,
    );
  });

  it("creates through the MCP tool when the gate is on", async () => {
    const stub = stubOsascript("mcp", { stdout: `x-apple-reminder://${REMINDER_IDS.packBags}` });
    const server = createRemindersServer(open, { enableWrite: true, osascriptPath: stub.path });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "remwrite-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const result = (await client.callTool({
        name: "create_reminder",
        arguments: { list: "Travel", title: "Pack bags" },
      })) as { isError?: boolean; content: { text: string }[] };
      assert.notEqual(result.isError, true);
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.reminder.subtasks[0].title, "Passport");
      assert.deepEqual(stub.args().slice(0, 2), [LIST_IDS.travel, "Pack bags"]);
    } finally {
      await client.close();
    }
  });
});
