//
//  mail-write.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import type { ReadOnlyIndex } from "./db.ts";
import { NOT_FOUND_LOCALLY } from "./format.ts";
import {
  explainMailFailure,
  LOCATE_MESSAGE_HANDLER,
  mailMessageRef,
  refArgs,
  type MailMessageRef,
} from "./mail-bridge.ts";
import { runOsascript } from "./osascript.ts";

export const WRITE_ENV = "APPLEMAIL_ENABLE_WRITE";

/**
 * Off unless explicitly set, and read when the server is built, so the mail
 * write tools are not merely refused — they do not exist in tools/list (#23).
 * Mail gets its own switch rather than sharing Calendar's or Reminders': each
 * server is registered separately, and enabling one kind of write must not
 * quietly enable another.
 */
export function writeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[WRITE_ENV];
  return value === "1" || value?.toLowerCase() === "true";
}

export type WriteOptions = {
  dryRun?: boolean;
  osascriptPath?: string;
  timeoutMs?: number;
};

type TargetRow = {
  id: number;
  url: string;
  deleted: number;
  header: string | null;
};

/**
 * The index row a write is aimed at, with what Mail.app must agree on before
 * anything changes: where it lives and its Message-ID header.
 *
 * The header is the guard carried over from the #57 review. ROWIDs are
 * AUTOINCREMENT and never reused, but a mailbox rebuild recreates the index
 * and numbers from 1 again, so an id handed out before a rebuild can name a
 * different message after it. Matching the header as well means a stale id
 * fails instead of changing the wrong message.
 */
export function resolveWriteTarget(
  index: ReadOnlyIndex,
  id: number,
): { ref: MailMessageRef; messageIdHeader: string } {
  const hasGlobalData = index.get<{ n: number }>(
    `SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'message_global_data'`,
  );
  if (!hasGlobalData?.n) {
    throw new Error("This envelope index has no message_global_data table, so a write cannot be verified. Refusing.");
  }
  const row = index.get<TargetRow>(
    `SELECT m.ROWID AS id, mb.url AS url, m.deleted AS deleted, g.message_id_header AS header
     FROM messages m
     JOIN mailboxes mb ON mb.ROWID = m.mailbox
     LEFT JOIN message_global_data g ON g.ROWID = m.global_message_id
     WHERE m.ROWID = ?`,
    [id],
  );
  if (!row) {
    throw new Error(`Message ${id}: ${NOT_FOUND_LOCALLY}`);
  }
  if (row.deleted) {
    throw new Error(`Message ${id} is deleted; refusing to change it.`);
  }
  const header = stripAngles(row.header);
  if (!header) {
    throw new Error(
      `Message ${id} has no Message-ID header in the index, so Mail.app's copy cannot be confirmed as the same message. Refusing.`,
    );
  }
  return { ref: mailMessageRef(row.url, id), messageIdHeader: header };
}

/** The index stores `<id@host>`; Mail's AppleScript `message id` has no brackets. */
function stripAngles(header: string | null): string {
  return (header ?? "").trim().replace(/^<(.*)>$/, "$1").trim();
}

export type FlagResult = {
  id: number;
  dryRun: boolean;
  /** The flag as Mail.app reports it after the change; the requested value on a dry run. */
  flagged: boolean;
  /** Whether Mail.app actually had to change anything. */
  changed: boolean | null;
  note: string;
  arguments?: string[];
};

/**
 * Flags or unflags one message through Mail.app. The smallest write there is:
 * it changes a status Mail itself toggles, creates nothing, and is undone by
 * the opposite call. Before touching it, the script confirms Mail's copy has
 * the Message-ID header the index recorded; after, it reports the flag Mail
 * now holds rather than the one that was asked for.
 */
export function setFlag(index: ReadOnlyIndex, id: number, flagged: boolean, options: WriteOptions = {}): FlagResult {
  const target = resolveWriteTarget(index, id);
  const args = [...refArgs(target.ref), target.messageIdHeader, flagged ? "1" : "0"];
  if (options.dryRun) {
    return {
      id,
      dryRun: true,
      flagged,
      changed: null,
      note: "Dry run — nothing was changed, and Mail.app was not contacted: the Message-ID is only checked on a real run.",
      arguments: args,
    };
  }
  const out = runOsascript(SET_FLAG_SCRIPT, args, {
    app: "Mail",
    osascriptPath: options.osascriptPath,
    timeoutMs: options.timeoutMs,
    explain: explainWriteFailure,
  });
  const fields = (out ?? "").split("\u001f");
  const [before, after] = fields;
  // Mail answered, but not in the shape this script returns. Reading defaults
  // out of it would report a flag that was never observed, so it is an error —
  // and one that says the change may already have happened.
  if (fields.length !== 2 || !isBooleanText(before) || !isBooleanText(after)) {
    throw new Error(
      `Mail.app returned an unexpected answer (${JSON.stringify(out)}), so message ${id}'s flag is unknown. ` +
        "It may have changed; check the message in Mail before retrying.",
    );
  }
  const now = after === "true";
  return {
    id,
    dryRun: false,
    flagged: now,
    changed: before !== after,
    note: before === after ? `Already ${now ? "flagged" : "unflagged"}; nothing changed.` : `${now ? "Flagged" : "Unflagged"} in Mail.app.`,
  };
}

function isBooleanText(value: string | undefined): boolean {
  return value === "true" || value === "false";
}

function explainWriteFailure(message: string): string | null {
  if (/Message-ID mismatch/i.test(message)) {
    return (
      `${message}. Mail.app has a different message under this id than the index does — ` +
      "the index may have been rebuilt since the id was obtained. Nothing was changed; search again for a fresh id."
    );
  }
  return explainMailFailure(message);
}

/**
 * argv: accountId, mailbox, id (the locate triple), expected Message-ID,
 * "1"/"0". The header check comes before the write in the same script, so no
 * other process can swap the message in between.
 */
const SET_FLAG_SCRIPT = `
on run argv
  set theMessage to locateMessage(item 1 of argv, item 2 of argv, (item 3 of argv) as integer)
  set expectedHeader to item 4 of argv
  set wantFlag to (item 5 of argv is "1")
  tell application "Mail"
    set actualHeader to message id of theMessage
  end tell
  -- AppleScript compares text case-insensitively unless told otherwise, and
  -- Message-IDs are case-sensitive.
  considering case
    if actualHeader is not expectedHeader then error "Message-ID mismatch for id " & (item 3 of argv)
  end considering
  tell application "Mail"
    set wasFlagged to flagged status of theMessage
    if wasFlagged is not wantFlag then set flagged status of theMessage to wantFlag
    set nowFlagged to flagged status of theMessage
  end tell
  set AppleScript's text item delimiters to (character id 31)
  return {wasFlagged as text, nowFlagged as text} as text
end run
${LOCATE_MESSAGE_HANDLER}`;

export { SET_FLAG_SCRIPT };
