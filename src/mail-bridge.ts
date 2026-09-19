//
//  mail-bridge.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import { runOsascript, type RunOptions } from "./osascript.ts";
import { parseMailboxUrl } from "./store.ts";

/**
 * Where Mail.app keeps a message the envelope index knows by ROWID.
 *
 * Verified against Mail on macOS 26.6 on 2026-09-19, read-only:
 * - Mail's AppleScript `id` of a message is the index's ROWID (128097 was
 *   "RE: Contact" in both).
 * - The account part of an `imap://` mailbox URL is the AppleScript
 *   `account id` (4A248A75-… for iCloud, 01523694-… for Google).
 * - The path, URL-decoded, addresses the mailbox directly, nested ones
 *   included: `mailbox "[Gmail]/Important" of account id "…"`.
 * - `local://` mailboxes are "On My Mac" and are top-level `mailbox "Outbox"`,
 *   not mailboxes of any account.
 */
export type MailMessageRef = {
  /** null for an On My Mac mailbox, which belongs to no account. */
  accountId: string | null;
  mailbox: string;
  id: number;
};

const ACCOUNT_SCHEMES = new Set(["imap", "pop", "ews"]);

export function mailMessageRef(mailboxUrl: string, rowId: number): MailMessageRef {
  if (!Number.isInteger(rowId) || rowId <= 0) {
    throw new Error(`Invalid message id: ${rowId}`);
  }
  const parsed = parseMailboxUrl(mailboxUrl);
  if (!parsed.path) {
    throw new Error(`Cannot address a message in Mail.app from mailbox URL ${mailboxUrl}: it names no mailbox.`);
  }
  if (parsed.scheme === "local") {
    return { accountId: null, mailbox: parsed.path, id: rowId };
  }
  if (ACCOUNT_SCHEMES.has(parsed.scheme)) {
    return { accountId: parsed.accountId, mailbox: parsed.path, id: rowId };
  }
  // Refused rather than guessed: an unknown scheme is a store layout nobody
  // has checked, and a write aimed at the wrong mailbox is not undoable.
  throw new Error(`Cannot address a message in Mail.app from a ${parsed.scheme}:// mailbox (${mailboxUrl}).`);
}

/** The three `on run argv` arguments every message script starts with. */
export function refArgs(ref: MailMessageRef): string[] {
  return [ref.accountId ?? "", ref.mailbox, String(ref.id)];
}

/**
 * The shared lookup every Mail script uses to find its message: argv items
 * 1–3, as `refArgs` lays them out. By id within the one mailbox the index
 * placed it in, so a message is never matched by subject or sender, and a
 * missing one is an error naming what was looked for rather than whichever
 * message happened to be first.
 */
export const LOCATE_MESSAGE_HANDLER = `
on locateMessage(accountId, mailboxName, messageId)
  tell application "Mail"
    if accountId is "" then
      set theMailbox to mailbox mailboxName
    else
      set theMailbox to mailbox mailboxName of account id accountId
    end if
    set matches to (messages of theMailbox whose id is messageId)
    if (count of matches) is 0 then error "No message with id " & messageId & " in mailbox " & mailboxName
    return item 1 of matches
  end tell
end locateMessage
`;

export type MailProbe = {
  subject: string;
  sender: string;
  read: boolean;
  flagged: boolean;
};

const PROBE_SCRIPT = `
on run argv
  set theMessage to locateMessage(item 1 of argv, item 2 of argv, (item 3 of argv) as integer)
  tell application "Mail"
    set fields to {subject of theMessage, sender of theMessage, read status of theMessage as text, flagged status of theMessage as text}
  end tell
  set AppleScript's text item delimiters to (character id 31)
  return fields as text
end run
${LOCATE_MESSAGE_HANDLER}`;

/** Mail-specific wording; the shared runner covers Automation denials and a missing app. */
export function explainMailFailure(message: string): string | null {
  if (/No message with id/i.test(message)) {
    return `${message}. Mail.app no longer has it there — it may have been moved or deleted since the index was read.`;
  }
  if (/-1728|Can['’]t get (mailbox|account)/i.test(message)) {
    return `${message}. Mail.app has no such mailbox or account; the index may be out of date.`;
  }
  return null;
}

/**
 * Read-only: asks Mail.app for the message the index knows by `ref`. It is
 * how the bridge is checked end to end before anything is ever written
 * through it, and it changes nothing — not even the read flag.
 */
export function probeMessage(
  ref: MailMessageRef,
  options: Omit<RunOptions, "app" | "explain"> = {},
): MailProbe {
  const out = runOsascript(PROBE_SCRIPT, refArgs(ref), {
    ...options,
    app: "Mail",
    explain: explainMailFailure,
  });
  const [subject = "", sender = "", read = "", flagged = ""] = (out ?? "").split("\u001f");
  return { subject, sender, read: read === "true", flagged: flagged === "true" };
}
