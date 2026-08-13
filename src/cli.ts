#!/usr/bin/env node
//
//  cli.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import { openIndex } from "./db.ts";
import { parseDateInput } from "./format.ts";
import { listAccounts, listMailboxes } from "./mailboxes.ts";
import { search } from "./search.ts";
import { findMailStore } from "./store.ts";
import type { SearchQuery } from "./types.ts";

const USAGE = `Usage:
  applemail search [options]
  applemail list-mailboxes [options]
  applemail list-accounts [options]

Read-only. The live Mail envelope index is never opened by SQLite;
it is APFS-cloned to a temp snapshot first. Tests should pass --index
pointing at a fixture, not ~/Library/Mail.

Options:
  --index <path>     Envelope index file (skips live-store detection)
  --from <text>      Sender address or display name substring
  --to <text>        Recipient address or display name substring
  --subject <text>   Subject substring
  --after <date>     date_received >= ISO-8601 (or unix epoch)
  --before <date>    date_received <= ISO-8601 (or unix epoch)
  --mailbox <text>   Mailbox url/path substring (e.g. INBOX)
  --read             Only read messages
  --unread           Only unread messages
  --flagged          Only flagged messages
  --unflagged        Only unflagged messages
  --include-deleted  Include deleted = 1 rows (default: deleted = 0)
  --limit <n>        Max rows (default 50, hard cap 1000)
  --help             Show this help
`;

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE);
    process.exit(args.length === 0 ? 1 : 0);
  }

  const command = args[0];
  if (command.startsWith("-")) {
    fail(`missing command. ${USAGE}`);
  }

  const flags = parseFlags(args.slice(1));
  const indexPath = flags.index ?? findMailStore().indexPath;
  const index = openIndex(indexPath);
  try {
    if (command === "search") {
      printJson(search(index, searchQueryFromFlags(flags)));
      return;
    }
    if (command === "list-mailboxes") {
      printJson({ mailboxes: listMailboxes(index) });
      return;
    }
    if (command === "list-accounts") {
      printJson({ accounts: listAccounts(index) });
      return;
    }
    fail(`unknown command: ${command}\n${USAGE}`);
  } finally {
    index.close();
  }
}

type Flags = {
  index?: string;
  from?: string;
  to?: string;
  subject?: string;
  after?: string;
  before?: string;
  mailbox?: string;
  read?: boolean;
  unread?: boolean;
  flagged?: boolean;
  unflagged?: boolean;
  includeDeleted?: boolean;
  limit?: number;
};

function parseFlags(argv: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        fail(`missing value for ${arg}`);
      }
      i += 1;
      return value;
    };
    switch (arg) {
      case "--index":
        flags.index = next();
        break;
      case "--from":
        flags.from = next();
        break;
      case "--to":
        flags.to = next();
        break;
      case "--subject":
        flags.subject = next();
        break;
      case "--after":
        flags.after = next();
        break;
      case "--before":
        flags.before = next();
        break;
      case "--mailbox":
        flags.mailbox = next();
        break;
      case "--limit":
        flags.limit = Number(next());
        if (!Number.isFinite(flags.limit)) {
          fail("--limit must be a number");
        }
        break;
      case "--read":
        flags.read = true;
        break;
      case "--unread":
        flags.unread = true;
        break;
      case "--flagged":
        flags.flagged = true;
        break;
      case "--unflagged":
        flags.unflagged = true;
        break;
      case "--include-deleted":
        flags.includeDeleted = true;
        break;
      default:
        fail(`unknown option: ${arg}`);
    }
  }
  if (flags.read && flags.unread) {
    fail("use only one of --read / --unread");
  }
  if (flags.flagged && flags.unflagged) {
    fail("use only one of --flagged / --unflagged");
  }
  return flags;
}

function searchQueryFromFlags(flags: Flags): SearchQuery {
  return {
    sender: flags.from,
    recipient: flags.to,
    subject: flags.subject,
    after: flags.after ? parseDateInput(flags.after) : undefined,
    before: flags.before ? parseDateInput(flags.before) : undefined,
    mailbox: flags.mailbox,
    read: flags.read ? true : flags.unread ? false : undefined,
    flagged: flags.flagged ? true : flags.unflagged ? false : undefined,
    includeDeleted: flags.includeDeleted,
    limit: flags.limit,
  };
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message.trim()}\n`);
  process.exit(1);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  fail(message);
}
