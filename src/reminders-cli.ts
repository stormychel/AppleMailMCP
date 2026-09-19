#!/usr/bin/env node
//
//  reminders-cli.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import { parseRangeBound } from "./calendar/format.ts";
import { getReminder, listReminderLists, searchReminders } from "./reminders/reminders.ts";
import { openRemindersSession } from "./reminders/session.ts";
import type { ReminderStatus } from "./reminders/types.ts";

const USAGE = `Usage:
  applerem lists [options]
  applerem search [options]
  applerem get --id <uuid> [options]
  applerem mcp

Read-only throughout: remindd keeps one Core Data store per account, and each
live store is APFS-cloned to a temp snapshot before SQLite opens it. There is
no write path.

Options:
  --db <path>            A Data-*.sqlite store (repeatable; skips discovery)
  --text <text>          Title or notes substring (search)
  --list <name|id>       List name substring or list id (search)
  --status <s>           open (default), completed or all (search)
  --due-from <date>      Due on or after; a bare date is the start of that local day
  --due-to <date>        Due on or before; a bare date is the end of that local day
  --flagged              Only flagged reminders
  --unflagged            Only unflagged reminders
  --id <uuid>            Reminder id (get)
  --limit <n>            Max rows (default 50, hard cap 1000)
  --help                 Show this help
`;

const STATUSES = new Set<ReminderStatus>(["open", "completed", "all"]);

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE);
    process.exit(args.length === 0 ? 1 : 0);
  }

  const command = args[0];
  if (command.startsWith("-")) {
    fail(`missing command. ${USAGE}`);
  }

  if (command === "mcp") {
    const { startStdioServer } = await import("./reminders-server.ts");
    await startStdioServer();
    return;
  }

  const flags = parseFlags(args.slice(1));
  const session = openRemindersSession({ dbPaths: flags.db });
  try {
    if (command === "lists") {
      printJson(listReminderLists(session));
      return;
    }
    if (command === "search") {
      printJson(
        searchReminders(session, {
          text: flags.text,
          list: flags.list,
          status: flags.status,
          dueFrom: flags.dueFrom ? parseRangeBound(flags.dueFrom, "from") : undefined,
          dueTo: flags.dueTo ? parseRangeBound(flags.dueTo, "to") : undefined,
          flagged: flags.flagged,
          limit: flags.limit,
        }),
      );
      return;
    }
    if (command === "get") {
      if (!flags.id) {
        fail("--id is required for get (search shows them)");
      }
      printJson(getReminder(session, flags.id));
      return;
    }
    fail(`unknown command: ${command}\n${USAGE}`);
  } finally {
    session.close();
  }
}

type Flags = {
  db?: string[];
  text?: string;
  list?: string;
  status?: ReminderStatus;
  dueFrom?: string;
  dueTo?: string;
  flagged?: boolean;
  id?: string;
  limit?: number;
};

function parseFlags(argv: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) {
        fail(`missing value for ${arg}`);
      }
      i += 1;
      return value;
    };
    switch (arg) {
      case "--db":
        (flags.db ??= []).push(next());
        break;
      case "--text":
        flags.text = next();
        break;
      case "--list":
        flags.list = next();
        break;
      case "--status": {
        const value = next() as ReminderStatus;
        if (!STATUSES.has(value)) {
          fail("--status must be open, completed or all");
        }
        flags.status = value;
        break;
      }
      case "--due-from":
        flags.dueFrom = next();
        break;
      case "--due-to":
        flags.dueTo = next();
        break;
      case "--flagged":
        flags.flagged = true;
        break;
      case "--unflagged":
        flags.flagged = false;
        break;
      case "--id":
        flags.id = next();
        break;
      case "--limit": {
        const value = Number(next());
        if (!Number.isFinite(value)) {
          fail("--limit must be a number");
        }
        flags.limit = value;
        break;
      }
      default:
        fail(`unknown option: ${arg}`);
    }
  }
  return flags;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
