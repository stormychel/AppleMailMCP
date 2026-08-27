//
//  calendar-server.test.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/08/2026.
//

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCalendarServer, MCP_MAX_LIMIT } from "../src/calendar-server.ts";
import { openCalendarSession } from "../src/calendar/session.ts";
import { CREATE_EVENT_SCRIPT, createEvent, writeEnabled } from "../src/calendar/write.ts";
import { createCalendarFixture, EVENT_IDS } from "./calendar-fixture.ts";

const fixture = createCalendarFixture();
const scratch = mkdtempSync(join(tmpdir(), "applecal-osascript-"));

type ToolResult = { isError?: boolean; content: { text: string }[] };

async function connectClient(options: { enableWrite?: boolean; osascriptPath?: string } = {}) {
  const server = createCalendarServer(
    () => openCalendarSession({ dbPath: fixture.dbPath }),
    { enableWrite: options.enableWrite ?? false, osascriptPath: options.osascriptPath },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "applecalendar-tests", version: "0.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    call: (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args }) as Promise<ToolResult>,
    listTools: async () => (await client.listTools()).tools.map((t) => t.name).sort(),
    close: () => client.close(),
  };
}

/**
 * Stands in for /usr/bin/osascript: records the argv it was handed and prints a
 * uid. It is what proves values reach AppleScript as arguments — a title
 * containing a quote arrives intact instead of closing a string in generated
 * source.
 */
function stubOsascript(name: string): { path: string; args: () => string[] } {
  const path = join(scratch, `${name}.sh`);
  const log = join(scratch, `${name}.log`);
  writeFileSync(
    path,
    // Drops the leading "-" (read the script from stdin) the way osascript
    // does, so the log holds exactly what `on run argv` would receive.
    `#!/bin/sh\ncat > /dev/null\nif [ "$1" = "-" ]; then shift; fi\n: > "${log}"\nfor a in "$@"; do printf '%s\\n' "$a" >> "${log}"; done\nprintf 'UID-FROM-CALENDAR\\n'\n`,
  );
  chmodSync(path, 0o755);
  return {
    path,
    args: () => readFileSync(log, "utf8").split("\n").slice(0, -1),
  };
}

after(() => {
  rmSync(fixture.dir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

describe("calendar MCP server", () => {
  it("registers only read tools when writing is not enabled", async () => {
    const client = await connectClient();
    try {
      assert.deepEqual(await client.listTools(), ["get_event", "list_calendars", "search_events"]);
    } finally {
      await client.close();
    }
  });

  it("adds create_event only when the gate is on", async () => {
    const client = await connectClient({ enableWrite: true });
    try {
      assert.deepEqual(await client.listTools(), [
        "create_event",
        "get_event",
        "list_calendars",
        "search_events",
      ]);
    } finally {
      await client.close();
    }
  });

  /**
   * The tests above hand `enableWrite` in explicitly, which cannot catch the
   * production path flipping. This one exercises what the deployed server
   * actually does: no option at all, gate read from the environment.
   */
  it("omits create_event on the production default with the variable unset", async () => {
    const previous = process.env.APPLECAL_ENABLE_WRITE;
    delete process.env.APPLECAL_ENABLE_WRITE;
    try {
      const server = createCalendarServer(() => openCalendarSession({ dbPath: fixture.dbPath }));
      const registered = (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
      assert.deepEqual(Object.keys(registered).sort(), ["get_event", "list_calendars", "search_events"]);

      process.env.APPLECAL_ENABLE_WRITE = "1";
      const gated = createCalendarServer(() => openCalendarSession({ dbPath: fixture.dbPath }));
      const gatedTools = (gated as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
      assert.equal(Object.keys(gatedTools).includes("create_event"), true);
    } finally {
      if (previous === undefined) {
        delete process.env.APPLECAL_ENABLE_WRITE;
      } else {
        process.env.APPLECAL_ENABLE_WRITE = previous;
      }
    }
  });

  it("defaults the gate off, whatever the environment happens to hold", () => {
    assert.equal(writeEnabled({}), false);
    assert.equal(writeEnabled({ APPLECAL_ENABLE_WRITE: "yes" }), false);
    assert.equal(writeEnabled({ APPLECAL_ENABLE_WRITE: "1" }), true);
    assert.equal(writeEnabled({ APPLECAL_ENABLE_WRITE: "true" }), true);
  });

  it("returns events as JSON over the protocol", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("search_events", { from: "2026-09-01", to: "2026-09-30" });
      assert.equal(result.isError, undefined);
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.source, "local");
      assert.equal(payload.events.some((e: { title: string }) => e.title === "Standup"), true);
      assert.equal(payload.occurrenceWindow.start, "2026-01-01T00:00:00.000Z");
    } finally {
      await client.close();
    }
  });

  it("rejects a limit above the cap at the protocol layer", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("search_events", { limit: MCP_MAX_LIMIT + 1 });
      assert.equal(result.isError, true);
    } finally {
      await client.close();
    }
  });

  it("returns a missing event as an error envelope, not a transport error", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("get_event", { id: 99999 });
      assert.equal(result.isError, true);
      assert.match(JSON.parse(result.content[0].text).error, /not found locally/);
    } finally {
      await client.close();
    }
  });

  it("reads one event in full", async () => {
    const client = await connectClient();
    try {
      const result = await client.call("get_event", { id: EVENT_IDS.standup });
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.organizer, "Ada Lovelace <ada@example.com>");
      assert.equal(payload.attendees.length, 2);
    } finally {
      await client.close();
    }
  });
});

describe("create_event", () => {
  it("writes nothing on a dry run, even with osascript unavailable", () => {
    const result = createEvent(
      { calendar: "Personal", title: "Coffee", start: "2026-09-01T14:00" },
      { dryRun: true, osascriptPath: "/nonexistent/osascript" },
    );
    assert.equal(result.created, false);
    assert.equal(result.dryRun, true);
    assert.equal(result.end, "2026-09-01T15:00", "defaults to one hour");
    assert.deepEqual(result.arguments?.slice(0, 5), [
      "Personal",
      "Coffee",
      "2026-09-01T14:00",
      "2026-09-01T15:00",
      "0",
    ]);
  });

  it("keeps an all-day event on its own day", () => {
    const result = createEvent(
      { calendar: "Personal", title: "Offsite", start: "2026-09-03", allDay: true },
      { dryRun: true },
    );
    assert.equal(result.allDay, true);
    assert.equal(result.start, "2026-09-03T00:00");
    assert.equal(result.end, "2026-09-03T00:00");
  });

  it("passes values as arguments, so a quote in a title stays data", () => {
    const stub = stubOsascript("quoted");
    const title = `Dinner with "Ada" \\ O'Brien\nsecond line`;
    const result = createEvent(
      { calendar: "Personal", title, start: "2026-09-01T18:00", notes: "bring wine", alarmMinutesBefore: 15 },
      { osascriptPath: stub.path },
    );
    assert.equal(result.created, true);
    assert.equal(result.uid, "UID-FROM-CALENDAR");
    const args = stub.args();
    assert.equal(args[0], "Personal");
    // The newline in the title becomes two log lines; the joined form is what
    // osascript received.
    assert.equal(args.slice(1, 3).join("\n"), title);
    // Nine positional values plus the calendar id, which is empty when the
    // calendar was named by title.
    assert.equal(args.at(-2), "15");
    assert.equal(args.at(-1), "");
  });

  it("refuses a date that does not exist rather than rolling it forward", () => {
    assert.throws(
      () => createEvent({ calendar: "Personal", title: "x", start: "2026-02-29T12:00" }, { dryRun: true }),
      /no such day/,
    );
  });

  it("refuses a local time the clocks skip over", () => {
    // Only meaningful where the machine observes a spring-forward gap; where it
    // does not, the time is real and creating it is correct.
    const gap = new Date("2026-03-29T02:30");
    if (gap.getHours() === 2) {
      return;
    }
    assert.throws(
      () => createEvent({ calendar: "Personal", title: "x", start: "2026-03-29T02:30" }, { dryRun: true }),
      /does not exist in this Mac's timezone/,
    );
  });

  it("keeps a UTC start meaning the same instant", () => {
    const utc = createEvent(
      { calendar: "Personal", title: "x", start: "2026-09-01T12:00Z" },
      { dryRun: true },
    );
    const local = new Date("2026-09-01T12:00Z");
    const pad = (n: number) => String(n).padStart(2, "0");
    assert.equal(utc.start, `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}T${pad(local.getHours())}:${pad(local.getMinutes())}`);
  });

  it("refuses an alarm that would fire after the event", () => {
    assert.throws(
      () =>
        createEvent(
          { calendar: "Personal", title: "x", start: "2026-09-01T18:00", alarmMinutesBefore: -15 },
          { dryRun: true },
        ),
      /alarmMinutesBefore must be a whole number/,
    );
  });

  it("refuses input shapes Date would parse by guessing", () => {
    for (const start of ["2026-2-29", "2026/02/29", "+010000-01-01T00:00Z", "next tuesday", "1 Sep 2026"]) {
      assert.throws(
        () => createEvent({ calendar: "Personal", title: "x", start }, { dryRun: true }),
        /Invalid date-time/,
        start,
      );
    }
  });

  it("refuses an impossible date even when it names an instant", () => {
    // The offset form skips the round-trip check, so the digits themselves have
    // to be checked: `new Date("2026-02-29T12:00Z")` answers 1 March.
    for (const start of ["2026-02-29T12:00Z", "2026-13-01T10:00Z", "2026-09-31T10:00+02:00"]) {
      assert.throws(
        () => createEvent({ calendar: "Personal", title: "x", start }, { dryRun: true }),
        /no such day/,
        start,
      );
    }
  });

  it("refuses seconds rather than silently creating a different time", () => {
    assert.throws(
      () => createEvent({ calendar: "Personal", title: "x", start: "2026-09-01T10:00:59Z" }, { dryRun: true }),
      /not on the minute/,
    );
    // A literal :00 is the same instant, so it stays valid.
    assert.equal(
      createEvent({ calendar: "Personal", title: "x", start: "2026-09-01T10:00:00Z" }, { dryRun: true }).dryRun,
      true,
    );
  });

  it("does not read a year below 100 as nineteen-hundred", () => {
    const result = createEvent(
      { calendar: "Personal", title: "x", start: "0001-01-01T10:00" },
      { dryRun: true },
    );
    assert.equal(result.start, "0001-01-01T10:00");
    assert.equal(result.end, "0001-01-01T11:00");
  });

  it("refuses an hour the clocks repeat, which cannot be said unambiguously", () => {
    const overlap = new Date("2026-10-25T02:30");
    const anHourLater = new Date(overlap.getTime() + 3_600_000);
    // Only meaningful where the machine observes a fall-back overlap.
    if (anHourLater.getHours() !== overlap.getHours()) {
      return;
    }
    assert.throws(
      () => createEvent({ calendar: "Personal", title: "x", start: "2026-10-25T02:30" }, { dryRun: true }),
      /ambiguous on this Mac/,
    );
  });

  it("accepts an event that straddles a clock change", () => {
    // 23:30Z to 02:30Z is three hours forward across Europe's fall-back night.
    // Both endpoints are outside the repeated hour, so both are expressible;
    // the event must not be rejected for the wall clock advancing by only two.
    const result = createEvent(
      {
        calendar: "Personal",
        title: "Night shift",
        start: "2026-10-24T23:30Z",
        end: "2026-10-25T02:30Z",
      },
      { dryRun: true },
    );
    assert.equal(result.dryRun, true);
    assert.notEqual(result.start, result.end);
  });

  it("refuses a fractional alarm rather than rounding it", () => {
    assert.throws(
      () =>
        createEvent(
          { calendar: "Personal", title: "x", start: "2026-09-01T18:00", alarmMinutesBefore: 1.5 },
          { dryRun: true },
        ),
      /whole number/,
    );
  });

  it("takes a calendar id when a title would be ambiguous", () => {
    const result = createEvent(
      { calendarId: "CAL-1", title: "x", start: "2026-09-01T14:00" },
      { dryRun: true },
    );
    assert.equal(result.calendar, "CAL-1");
    assert.equal(result.arguments?.at(-1), "CAL-1");
    assert.throws(
      () => createEvent({ title: "x", start: "2026-09-01T14:00" }, { dryRun: true }),
      /calendar is required/,
    );
    // Two selectors that disagree have no safe resolution.
    assert.throws(
      () =>
        createEvent(
          { calendar: "Personal", calendarId: "CAL-2", title: "x", start: "2026-09-01T14:00" },
          { dryRun: true },
        ),
      /not both/,
    );
  });

  it("refuses a default end that lands inside a repeated hour", () => {
    // An hour after 01:30 on the night the clocks go back is 02:30, which is
    // refused when typed and must not arrive by default either.
    const overlap = new Date("2026-10-25T02:30");
    if (new Date(overlap.getTime() + 3_600_000).getHours() !== overlap.getHours()) {
      return;
    }
    assert.throws(
      () => createEvent({ calendar: "Personal", title: "x", start: "2026-10-25T01:30" }, { dryRun: true }),
      /The default end, one hour after the start,.*ambiguous/s,
    );
  });

  it("refuses an end before the start", () => {
    assert.throws(
      () =>
        createEvent(
          { calendar: "Personal", title: "Backwards", start: "2026-09-01T18:00", end: "2026-09-01T17:00" },
          { dryRun: true },
        ),
      /before start/,
    );
  });

  it("requires a calendar and a title", () => {
    assert.throws(
      () => createEvent({ calendar: "", title: "x", start: "2026-09-01T18:00" }, { dryRun: true }),
      /calendar is required/,
    );
    assert.throws(
      () => createEvent({ calendar: "Personal", title: "  ", start: "2026-09-01T18:00" }, { dryRun: true }),
      /title is required/,
    );
  });

  it("rejects a start it cannot parse rather than guessing", () => {
    assert.throws(
      () => createEvent({ calendar: "Personal", title: "x", start: "next tuesday" }, { dryRun: true }),
      /Invalid date-time/,
    );
  });

  it("explains an Automation denial instead of surfacing -1743", () => {
    const path = join(scratch, "denied.sh");
    writeFileSync(path, `#!/bin/sh\ncat > /dev/null\necho "execution error: Not authorized to send Apple events to Calendar. (-1743)" >&2\nexit 1\n`);
    chmodSync(path, 0o755);
    assert.throws(
      () => createEvent({ calendar: "Personal", title: "x", start: "2026-09-01T18:00" }, { osascriptPath: path }),
      /Privacy & Security → Automation/,
    );
  });

  /**
   * osacompile resolves Calendar.app's scripting dictionary, so this catches a
   * misspelled `allday event` or a `display alarms` that no longer exists —
   * without creating anything. It is the closest check to the real thing that
   * does not touch the user's calendar.
   */
  it("compiles against Calendar.app's scripting dictionary", () => {
    const path = join(scratch, "create.applescript");
    writeFileSync(path, CREATE_EVENT_SCRIPT);
    const result = spawnSync("/usr/bin/osacompile", ["-o", join(scratch, "create.scpt"), path], {
      encoding: "utf8",
    });
    if (result.error) {
      // Non-macOS or a stripped system: nothing to assert about AppleScript.
      return;
    }
    assert.equal(result.status, 0, result.stderr);
  });

  it("creates through the protocol when the gate is on", async () => {
    const stub = stubOsascript("protocol");
    const client = await connectClient({ enableWrite: true, osascriptPath: stub.path });
    try {
      const result = await client.call("create_event", {
        calendar: "Personal",
        title: "Review",
        start: "2026-09-02T10:00",
        end: "2026-09-02T11:00",
      });
      assert.equal(result.isError, undefined);
      const payload = JSON.parse(result.content[0].text);
      assert.equal(payload.created, true);
      assert.equal(payload.uid, "UID-FROM-CALENDAR");
      assert.deepEqual(stub.args().slice(0, 4), ["Personal", "Review", "2026-09-02T10:00", "2026-09-02T11:00"]);
    } finally {
      await client.close();
    }
  });
});
