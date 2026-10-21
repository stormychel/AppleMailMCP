//
//  calendar-delete.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 21/10/2026.
//

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCalendarServer } from "../src/calendar-server.ts";
import { DEFAULT_DELETE_HELPER, deleteEnabled, deleteEvent, type DeleteRequest } from "../src/calendar/delete.ts";
import { openCalendarSession } from "../src/calendar/session.ts";
import { apple, createCalendarFixture, EVENT_IDS } from "./calendar-fixture.ts";

const fixture = createCalendarFixture();
const scratch = mkdtempSync(join(tmpdir(), "applecal-delete-"));

// Two events the shared fixture lacks: a meeting someone else organises, and
// a uid that two rows share.
{
  const db = new DatabaseSync(fixture.dbPath);
  db.exec(`
    INSERT INTO CalendarItem (ROWID, summary, start_date, start_tz, end_date, end_tz, all_day, calendar_id,
      organizer_id, status, hidden, has_recurrences, has_attachment, has_attendees, UUID, entity_type)
    VALUES
      (20, 'Invited lunch', ${apple("2026-09-04T11:00:00Z")}, 'Europe/Brussels', ${apple("2026-09-04T12:00:00Z")},
        'Europe/Brussels', 0, 1, 20, 1, 0, 0, 0, 1, 'UID-INVITED', 2),
      (21, 'Twin A', ${apple("2026-09-05T11:00:00Z")}, 'UTC', ${apple("2026-09-05T12:00:00Z")}, 'UTC', 0, 1,
        NULL, 1, 0, 0, 0, 0, 'UID-TWIN', 2),
      (22, 'Twin B', ${apple("2026-09-05T11:00:00Z")}, 'UTC', ${apple("2026-09-05T12:00:00Z")}, 'UTC', 0, 1,
        NULL, 1, 0, 0, 0, 0, 'UID-TWIN', 2),
      (23, 'Moved standup', ${apple("2026-09-09T13:00:00Z")}, 'UTC', ${apple("2026-09-09T14:00:00Z")}, 'UTC', 0, 1,
        NULL, 1, 0, 0, 0, 0, 'UID-DETACHED', 2);
    UPDATE CalendarItem SET orig_item_id = ${EVENT_IDS.weeklySync} WHERE ROWID = 23;
    -- A changed occurrence of the sprint review that became a meeting the user organises.
    INSERT INTO CalendarItem (ROWID, summary, start_date, start_tz, end_date, end_tz, all_day, calendar_id,
      organizer_id, status, hidden, has_recurrences, has_attachment, has_attendees, UUID, entity_type, orig_item_id)
    VALUES (24, 'Sprint review with client', ${apple("2026-09-30T09:00:00Z")}, 'UTC', ${apple("2026-09-30T10:00:00Z")}, 'UTC',
      0, 1, 22, 1, 0, 0, 0, 1, 'UID-SPRINT-CHANGED', 2, ${EVENT_IDS.sprintReview});
    INSERT INTO Identity (rowid, display_name, address) VALUES (20, 'Boss', 'boss@example.com');
    INSERT INTO Participant (ROWID, entity_type, type, status, role, identity_id, owner_id, email, is_self)
      VALUES (20, 2, 1, 1, 1, 20, 20, 'boss@example.com', 0),
             (21, 2, 1, 0, 1, 1, 20, 'ada@example.com', 1),
             (22, 2, 1, 0, 1, 1, 24, 'ada@example.com', 1);
  `);
  db.close();
}

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

function withIndex<T>(fn: (index: ReturnType<typeof openCalendarSession>["index"]) => T): T {
  const session = openCalendarSession({ dbPath: fixture.dbPath });
  try {
    return fn(session.index);
  } finally {
    session.close();
  }
}

const dry = (request: DeleteRequest) => withIndex((index) => deleteEvent(index, request, { dryRun: true }));

/** Stands in for the EventKit helper: logs its argv and prints a fixed answer. */
function stubHelper(name: string, stdout: string, status = 0) {
  const path = join(scratch, `${name}.sh`);
  const log = join(scratch, `${name}.log`);
  writeFileSync(
    path,
    `#!/bin/sh\n: > "${log}"\nfor a in "$@"; do printf '%s\\n' "$a" >> "${log}"; done\nprintf '%s' '${stdout}'\nexit ${status}\n`,
  );
  chmodSync(path, 0o755);
  return { path, args: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1) : null) };
}

describe("delete_event gate (#42)", () => {
  it("is its own switch: the create switch does not open it", () => {
    assert.equal(deleteEnabled({}), false);
    assert.equal(deleteEnabled({ APPLECAL_ENABLE_WRITE: "1" }), false);
    assert.equal(deleteEnabled({ APPLECAL_ENABLE_DELETE: "0" }), false);
    assert.equal(deleteEnabled({ APPLECAL_ENABLE_DELETE: "1" }), true);
    assert.equal(deleteEnabled({ APPLECAL_ENABLE_DELETE: "true" }), true);
  });

  async function tools(options: { enableWrite: boolean; enableDelete: boolean }) {
    const server = createCalendarServer(() => openCalendarSession({ dbPath: fixture.dbPath }), options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "calendar-delete-tests", version: "0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const list = (await client.listTools()).tools;
    await client.close();
    return list;
  }

  it("registers delete_event only with its own gate on, annotated destructive", async () => {
    const writeOnly = await tools({ enableWrite: true, enableDelete: false });
    assert.ok(!writeOnly.some((t) => t.name === "delete_event"), "create's gate exposed delete_event");
    const list = await tools({ enableWrite: false, enableDelete: true });
    const tool = list.find((t) => t.name === "delete_event");
    assert.ok(tool, "delete_event missing with its gate on");
    assert.equal(tool.annotations?.destructiveHint, true);
    assert.equal(tool.annotations?.readOnlyHint, false);
    assert.match(tool.description ?? "", /NO UNDO/);
    assert.ok(!list.some((t) => t.name === "create_event"), "delete's gate exposed create_event");
  });
});

describe("deleteEvent, against the read path (#42)", () => {
  it("resolves a one-off event by uid and hands the helper a title and start to check", () => {
    const result = dry({ uid: "UID-ANCIENT" });
    assert.equal(result.deleted, false);
    assert.equal(result.title, "Ancient dinner");
    assert.equal(result.span, "single");
    assert.deepEqual(result.arguments, [
      "delete", "--uid", "UID-ANCIENT", "--title", "Ancient dinner", "--start", result.start, "--span", "single",
    ]);
  });

  it("passes an all-day event's start as a plain date", () => {
    assert.equal(dry({ uid: "UID-OFFSITE" }).start, "2026-09-03");
  });

  it("refuses anything but a uid that names exactly one event", () => {
    assert.throws(() => dry({ uid: "" }), /uid is required/);
    assert.throws(() => dry({ uid: "Ancient dinner" }), /No event with uid/);
    assert.throws(() => dry({ uid: "UID-TWIN" }), /2 events share uid/);
    // A reminder shares the database and the uid space, never the verb.
    assert.throws(() => dry({ uid: "UID-REMINDER" }), /No event with uid/);
  });

  it("requires a span for a repeating event, with no default", () => {
    assert.throws(() => dry({ uid: "UID-WEEKLY" }), /repeats\. Pass span.*no default/);
    const series = dry({ uid: "UID-WEEKLY", span: "series" });
    assert.equal(series.span, "series");
    assert.equal(series.recurring, true);
    assert.deepEqual(series.arguments?.slice(-2), ["--span", "series"]);
  });

  it("refuses a span on an event that does not repeat", () => {
    assert.throws(() => dry({ uid: "UID-ANCIENT", span: "series" }), /does not repeat; leave span out/);
  });

  it("needs the occurrence's date for occurrence and future, and refuses it otherwise", () => {
    assert.throws(() => dry({ uid: "UID-WEEKLY", span: "occurrence" }), /needs occurrence/);
    assert.throws(() => dry({ uid: "UID-WEEKLY", span: "future" }), /needs occurrence/);
    assert.throws(
      () => dry({ uid: "UID-WEEKLY", span: "series", occurrence: "2026-09-09T13:00:00.000Z" }),
      /only goes with span occurrence or future/,
    );
    assert.throws(() => dry({ uid: "UID-WEEKLY", span: "occurrence", occurrence: "next week" }), /ISO-8601 instant/);
    const one = dry({ uid: "UID-WEEKLY", span: "occurrence", occurrence: "2026-09-09T13:00:00.000Z" });
    assert.deepEqual(one.arguments?.slice(-4), ["--span", "occurrence", "--occurrence", "2026-09-09T13:00:00.000Z"]);
  });

  it("refuses a meeting the user organises, since deleting it sends cancellations", () => {
    assert.throws(() => dry({ uid: "UID-STANDUP" }), /you organise it.*cancellation/);
  });

  it("refuses future and series when a changed occurrence is a meeting the user organises", () => {
    for (const span of ["series", "future"] as const) {
      const occurrence = span === "future" ? "2026-09-23T09:00:00.000Z" : undefined;
      assert.throws(
        () => dry({ uid: "UID-SPRINT", span, occurrence }),
        /changed occurrence of UID-SPRINT.*send cancellations/,
        span,
      );
    }
    // One untouched occurrence takes no changed occurrence with it.
    assert.equal(dry({ uid: "UID-SPRINT", span: "occurrence", occurrence: "2026-09-23T09:00:00.000Z" }).span, "occurrence");
  });

  it("allows a meeting someone else organises", () => {
    assert.equal(dry({ uid: "UID-INVITED" }).title, "Invited lunch");
  });

  it("refuses a detached occurrence by its own uid and points at the series", () => {
    assert.throws(() => dry({ uid: "UID-DETACHED" }), /series' uid with span occurrence/);
  });
});

describe("deleteEvent, through a stub helper (#42)", () => {
  const OK = '{"deleted":{"calendar":"Work","span":"single","start":"2019-05-05T18:00:00.000Z","title":"Ancient dinner","uid":"UID-ANCIENT"},"ok":true}';

  it("reports the deletion and that there is no undo", () => {
    const helper = stubHelper("ok", OK);
    const result = withIndex((index) => deleteEvent(index, { uid: "UID-ANCIENT" }, { helperPath: helper.path }));
    assert.equal(result.deleted, true);
    assert.equal(result.removedStart, "2019-05-05T18:00:00.000Z");
    assert.match(result.note, /no undo/);
    assert.deepEqual(helper.args()?.slice(0, 3), ["delete", "--uid", "UID-ANCIENT"]);
  });

  it("never runs the helper for a request the read path refuses", () => {
    const helper = stubHelper("refused", OK);
    assert.throws(() => withIndex((index) => deleteEvent(index, { uid: "UID-STANDUP" }, { helperPath: helper.path })));
    assert.equal(helper.args(), null);
  });

  it("passes on the helper's own refusal, which says nothing was deleted", () => {
    const helper = stubHelper(
      "mismatch",
      '{"code":"mismatch","error":"Event UID-ANCIENT is titled \\"Other\\" in EventKit. Nothing was deleted.","ok":false}',
      1,
    );
    assert.throws(
      () => withIndex((index) => deleteEvent(index, { uid: "UID-ANCIENT" }, { helperPath: helper.path })),
      /titled "Other" in EventKit\. Nothing was deleted\./,
    );
  });

  it("calls any other answer an unknown outcome, not a failure to retry", () => {
    for (const [name, stdout, status] of [
      ["empty", "", 0],
      ["garbage", "Segmentation fault", 139],
      ["no-fields", '{"ok":true}', 0],
      ["ok-but-failed-exit", OK, 1],
    ] as const) {
      const helper = stubHelper(`odd-${name}`, stdout, status);
      assert.throws(
        () => withIndex((index) => deleteEvent(index, { uid: "UID-ANCIENT" }, { helperPath: helper.path })),
        /whether the event was deleted is unknown\. Check Calendar/,
        name,
      );
    }
  });

  it("says nothing was deleted only when the helper never started", () => {
    const helper = stubHelper("not-executable", OK);
    chmodSync(helper.path, 0o644);
    assert.throws(
      () => withIndex((index) => deleteEvent(index, { uid: "UID-ANCIENT" }, { helperPath: helper.path })),
      /Could not run the EventKit helper.*Nothing was deleted/,
    );
    // A helper that started and then ran out of time may already have deleted.
    const slow = join(scratch, "slow.sh");
    writeFileSync(slow, "#!/bin/sh\nsleep 5\n");
    chmodSync(slow, 0o755);
    assert.throws(
      () => withIndex((index) => deleteEvent(index, { uid: "UID-ANCIENT" }, { helperPath: slow, timeoutMs: 200 })),
      /did not answer in time, so whether the event was deleted is unknown/,
    );
  });

  it("says how to build the helper when it is missing", () => {
    assert.throws(
      () => withIndex((index) => deleteEvent(index, { uid: "UID-ANCIENT" }, { helperPath: join(scratch, "nope") })),
      /helper is not built.*build\.sh.*Nothing was deleted/,
    );
  });

  it("looks for the helper where build.sh puts it", () => {
    assert.match(DEFAULT_DELETE_HELPER, /helpers\/calendar-delete\/build\/applecal-delete$/);
  });
});
