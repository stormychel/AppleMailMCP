#!/usr/bin/env node
//
//  beeper-cli.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 17/12/2026.
//

import "./node-check.ts";
import { parseDateInput } from "./format.ts";
import { decodeCursor, getConversation, listChats, searchMessages } from "./beeper/beeper.ts";
import { openBeeperSession } from "./beeper/session.ts";

const USAGE = `Usage:
  applebeeper list-chats [options]
  applebeeper search [options]
  applebeeper conversation --chat <id> [options]
  applebeeper mcp

Read-only. Beeper Desktop's index.db is APFS-cloned to a temp snapshot before
SQLite opens it; account.db (Beeper's crypto keys) is never opened.

Options:
  --db <path>        An index.db to read instead (skips discovery; APPLEBEEPER_DB does the same)
  --network <name>   linkedin, twitter, whatsapp, beeper, ... (list-chats, search)
  --query <text>     Chat title or participant name substring (list-chats)
  --text <text>      Words in the message text (search)
  --chat <id>        Chat id from list-chats (search, conversation)
  --from-me          Only messages you sent (search)
  --not-from-me      Only messages you received (search)
  --after <date>     Lower bound: ISO-8601, YYYYMMDD or unix epoch (search)
  --before <date>    Inclusive upper bound (search, conversation)
  --cursor <token>   nextCursor from a previous conversation call
  --max-chars <n>    Truncate each message (conversation)
  --limit <n>        Max rows (default 50, hard cap 1000)
  --help             Show this help
`;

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
    const { startStdioServer } = await import("./beeper-server.ts");
    await startStdioServer();
    return;
  }

  const flags = parseFlags(args.slice(1));
  const session = openBeeperSession({ dbPath: flags.db });
  try {
    if (command === "list-chats") {
      printJson(listChats(session.index, { network: flags.network, query: flags.query, limit: flags.limit }));
      return;
    }
    if (command === "search") {
      printJson(
        searchMessages(session.index, {
          text: flags.text,
          chatId: flags.chat,
          network: flags.network,
          fromMe: flags.fromMe,
          after: flags.after ? parseDateInput(flags.after) : undefined,
          before: flags.before ? parseDateInput(flags.before) : undefined,
          limit: flags.limit,
        }),
      );
      return;
    }
    if (command === "conversation") {
      if (!flags.chat) {
        fail("--chat is required for conversation (list-chats shows them)");
      }
      printJson(
        getConversation(session.index, flags.chat, {
          limit: flags.limit,
          before: flags.before ? parseDateInput(flags.before) : undefined,
          cursor: flags.cursor ? decodeCursor(flags.cursor) : undefined,
          maxChars: flags.maxChars,
        }),
      );
      return;
    }
    fail(`unknown command: ${command}\n${USAGE}`);
  } finally {
    session.close();
  }
}

type Flags = {
  db?: string;
  network?: string;
  query?: string;
  text?: string;
  chat?: string;
  fromMe?: boolean;
  after?: string;
  before?: string;
  cursor?: string;
  maxChars?: number;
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
    const number = (): number => {
      const value = Number(next());
      if (!Number.isFinite(value)) {
        fail(`${arg} must be a number`);
      }
      return value;
    };
    switch (arg) {
      case "--db":
        flags.db = next();
        break;
      case "--network":
        flags.network = next();
        break;
      case "--query":
        flags.query = next();
        break;
      case "--text":
        flags.text = next();
        break;
      case "--chat":
        flags.chat = next();
        break;
      case "--from-me":
        flags.fromMe = true;
        break;
      case "--not-from-me":
        flags.fromMe = false;
        break;
      case "--after":
        flags.after = next();
        break;
      case "--before":
        flags.before = next();
        break;
      case "--cursor":
        flags.cursor = next();
        break;
      case "--max-chars":
        flags.maxChars = number();
        break;
      case "--limit":
        flags.limit = number();
        break;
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
