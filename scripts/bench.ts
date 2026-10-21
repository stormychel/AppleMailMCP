#!/usr/bin/env node
//
//  bench.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 15/10/2026.
//

// Times the same query through the envelope index and through Mail.app's
// AppleScript `whose` filter (#27). Read-only on both sides: the index is a
// snapshot as always, and the AppleScript only asks Mail for ids.
//
//   node scripts/bench.ts --mailbox 'imap://<account>/INBOX' --from apple.com --subject review --after 2026-01-01
//
// Mail.app has to be running; this never launches it.

import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";
import { parseDateInput } from "../src/format.ts";
import { mailMessageRef, runMailScript } from "../src/mail-bridge.ts";
import { appIsRunning } from "../src/osascript.ts";
import { search } from "../src/search.ts";
import { openSession } from "../src/session.ts";

const { values } = parseArgs({
  options: {
    mailbox: { type: "string" },
    from: { type: "string", default: "" },
    subject: { type: "string", default: "" },
    after: { type: "string" },
    runs: { type: "string", default: "3" },
  },
});

if (!values.mailbox) {
  process.stderr.write("--mailbox <url> is required, exactly as `applemail list-mailboxes` prints it\n");
  process.exit(2);
}
if (!appIsRunning("Mail")) {
  process.stderr.write("Mail.app is not running; open it first. This benchmark never launches it.\n");
  process.exit(2);
}

const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 1 || runs > 100) {
  process.stderr.write("--runs must be a whole number from 1 to 100\n");
  process.exit(2);
}
const mailbox = values.mailbox;
const after = values.after ? parseDateInput(values.after) : undefined;

// Any id will do: only the account and mailbox parts of the ref are used.
const ref = mailMessageRef(mailbox, 1);

const WHOSE_SCRIPT = `
on run argv
  set {accountId, mailboxName, senderPart, subjectPart, hasCutoff, y, mo, d, h, mi, se} to argv
  if hasCutoff is "1" then set cutoff to my wallClock(y as integer, mo as integer, d as integer, h as integer, mi as integer, se as integer)
  my requireMail()
  tell application "Mail"
    if accountId is "" then
      set theMailbox to mailbox mailboxName
    else
      set theMailbox to mailbox mailboxName of account id accountId
    end if
    set total to count of messages of theMailbox
    if hasCutoff is "1" then
      set found to id of (messages of theMailbox whose sender contains senderPart and subject contains subjectPart and deleted status is false and date received ≥ cutoff)
    else
      set found to id of (messages of theMailbox whose sender contains senderPart and subject contains subjectPart and deleted status is false)
    end if
  end tell
  return (total as text) & " " & ((count of found) as text)
end run

-- AppleScript dates are local wall-clock, so the cutoff arrives as the local
-- components Node computed for the epoch; no UTC offset arithmetic here, which
-- would use today's offset and be an hour out across a DST boundary.
on wallClock(y, mo, d, h, mi, se)
  set t to current date
  set day of t to 1
  set year of t to y
  set month of t to mo
  set day of t to d
  set time of t to (h * 3600 + mi * 60 + se)
  return t
end wallClock
`;

function time<T>(fn: () => T): { ms: number; value: T } {
  const start = performance.now();
  const value = fn();
  return { ms: performance.now() - start, value };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

const indexOpen: number[] = [];
const indexQuery: number[] = [];
let indexCount = 0;
let indexCapped = false;
const cutoffArgs = (() => {
  if (after === undefined) return ["0", "0", "0", "0", "0", "0", "0"];
  const d = new Date(after * 1000);
  return ["1", d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()].map(String);
})();
for (let i = 0; i < runs; i++) {
  const opened = time(() => openSession());
  try {
    const result = time(() =>
      search(opened.value.index, {
        sender: values.from || undefined,
        subject: values.subject || undefined,
        mailbox,
        after,
        includeDeleted: false,
        limit: 1000,
      }),
    );
    indexOpen.push(opened.ms);
    indexQuery.push(result.ms);
    // The mailbox filter is a url substring; keep exactly the one mailbox
    // AppleScript searches, so nested children do not inflate the count.
    indexCount = result.value.messages.filter((row) => row.mailbox === mailbox).length;
    indexCapped = result.value.count === 1000;
  } finally {
    opened.value.close();
  }
}

const scriptMs: number[] = [];
let scriptOutput = "";
for (let i = 0; i < runs; i++) {
  const run = time(() =>
    // Through runMailScript, so the in-script guard refuses rather than
    // relaunching Mail if it quit since the check above.
    runMailScript(WHOSE_SCRIPT, [ref.accountId ?? "", ref.mailbox, values.from, values.subject, ...cutoffArgs], {
      env: {},
    }),
  );
  scriptMs.push(run.ms);
  scriptOutput = run.value ?? "";
}
const [mailboxSize, scriptCount] = scriptOutput.split(" ").map(Number);

const fmt = (ms: number) => `${ms.toFixed(1)} ms`;
console.log(
  JSON.stringify(
    {
      mailbox,
      mailboxSize,
      query: { from: values.from, subject: values.subject, after: values.after ?? null },
      runs,
      index: {
        matches: indexCapped ? `${indexCount} (hit the 1000-row cap; not comparable)` : indexCount,
        snapshotAndOpenMedian: fmt(median(indexOpen)),
        queryMedian: fmt(median(indexQuery)),
        totalMedian: fmt(median(indexOpen.map((ms, i) => ms + indexQuery[i]!))),
      },
      applescriptWhose: { matches: scriptCount, median: fmt(median(scriptMs)), all: scriptMs.map(fmt) },
      note:
        "Both sides exclude deleted messages and count the one mailbox only. Matching still differs at the " +
        "edges: SQLite LIKE folds case for ASCII only, and the index matches sender address and name separately " +
        "where Mail matches its combined sender string — keep queries ASCII and compare the counts.",
    },
    null,
    2,
  ),
);
