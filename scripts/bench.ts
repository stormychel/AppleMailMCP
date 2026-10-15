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
import { mailMessageRef } from "../src/mail-bridge.ts";
import { appIsRunning, runOsascript } from "../src/osascript.ts";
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
const mailbox = values.mailbox;
const after = values.after ? parseDateInput(values.after) : undefined;

// Any id will do: only the account and mailbox parts of the ref are used.
const ref = mailMessageRef(mailbox, 1);

const WHOSE_SCRIPT = `
on run argv
  set {accountId, mailboxName, senderPart, subjectPart, afterEpoch} to argv
  tell application "Mail"
    if accountId is "" then
      set theMailbox to mailbox mailboxName
    else
      set theMailbox to mailbox mailboxName of account id accountId
    end if
    set total to count of messages of theMailbox
    if afterEpoch is "" then
      set found to id of (messages of theMailbox whose sender contains senderPart and subject contains subjectPart)
    else
      set found to id of (messages of theMailbox whose sender contains senderPart and subject contains subjectPart and date received > (my epochToDate(afterEpoch as integer)))
    end if
  end tell
  return (total as text) & " " & ((count of found) as text)
end run

on epochToDate(epoch)
  -- AppleScript dates are local wall-clock; anchor on the Unix epoch in UTC.
  set base to current date
  set year of base to 1970
  set month of base to January
  set day of base to 1
  set time of base to 0
  return base + epoch + (time to GMT)
end epochToDate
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
    indexCount = result.value.count;
  } finally {
    opened.value.close();
  }
}

const scriptMs: number[] = [];
let scriptOutput = "";
for (let i = 0; i < runs; i++) {
  const run = time(() =>
    runOsascript(
      WHOSE_SCRIPT,
      [ref.accountId ?? "", ref.mailbox, values.from, values.subject, after === undefined ? "" : String(after)],
      { app: "Mail" },
    ),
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
        matches: indexCount,
        snapshotAndOpenMedian: fmt(median(indexOpen)),
        queryMedian: fmt(median(indexQuery)),
        totalMedian: fmt(median(indexOpen.map((ms, i) => ms + indexQuery[i]!))),
      },
      applescriptWhose: { matches: scriptCount, median: fmt(median(scriptMs)), all: scriptMs.map(fmt) },
      note:
        "Index matches are capped at 1000 and exclude deleted rows; the mailbox filter is a url substring, so " +
        "nested child mailboxes count too. A count mismatch on a large mailbox is expected for those reasons.",
    },
    null,
    2,
  ),
);
