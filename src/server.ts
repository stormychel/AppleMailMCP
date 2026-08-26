#!/usr/bin/env node
//
//  server.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import { basename } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { parseDateInput } from "./format.ts";
import { listAccounts, listMailboxes } from "./mailboxes.ts";
import { DEFAULT_BODY_CHARS, getMessage, getThread } from "./message.ts";
import { search } from "./search.ts";
import { openSession, type MailSession } from "./session.ts";

export const MCP_DEFAULT_LIMIT = 20;
export const MCP_MAX_LIMIT = 50;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const limitSchema = z.number().int().min(1).max(MCP_MAX_LIMIT).optional();

export function createMailServer(sessionFactory: () => MailSession = () => openSession()): McpServer {
  const server = new McpServer({
    name: "applemail",
    version: "0.3.0",
    title: "Apple Mail (read-only)",
  });

  const withSession = async (fn: (session: MailSession) => Promise<unknown> | unknown) => {
    // Opening the session is inside the try on purpose: a locked index, an
    // exhausted snapshot retry or a missing Full Disk Access grant has to come
    // back in the same {error: ...} envelope as every other failure.
    let session: MailSession | null = null;
    try {
      session = sessionFactory();
      const result = await fn(session);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [{ type: "text" as const, text: JSON.stringify({ error: message }, null, 2) }],
      };
    } finally {
      session?.close();
    }
  };

  server.registerTool(
    "search_mail",
    {
      title: "Search Mail",
      description:
        "Read-only search of the local Apple Mail envelope index. A zero-result search means not found locally, not that the email does not exist on the server. Never dumps a whole mailbox — results are capped.",
      inputSchema: {
        from: z.string().optional().describe("Sender substring"),
        to: z.string().optional().describe("Recipient substring"),
        subject: z.string().optional().describe("Subject substring"),
        after: z.string().optional().describe("Lower bound: ISO-8601, YYYYMMDD, or a unix epoch of 9+ digits"),
        before: z.string().optional().describe("Upper bound: ISO-8601, YYYYMMDD, or a unix epoch of 9+ digits"),
        mailbox: z.string().optional().describe("Mailbox url/path substring"),
        unread: z.boolean().optional(),
        flagged: z.boolean().optional(),
        includeDeleted: z.boolean().optional(),
        limit: limitSchema.describe(`Max rows (default ${MCP_DEFAULT_LIMIT}, cap ${MCP_MAX_LIMIT})`),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      withSession((session) =>
        search(
          session.index,
          {
            sender: args.from,
            recipient: args.to,
            subject: args.subject,
            after: args.after ? parseDateInput(args.after) : undefined,
            before: args.before ? parseDateInput(args.before) : undefined,
            mailbox: args.mailbox,
            read: args.unread === undefined ? undefined : !args.unread,
            flagged: args.flagged,
            includeDeleted: args.includeDeleted,
            limit: args.limit ?? MCP_DEFAULT_LIMIT,
          },
          { store: session.store },
        ),
      ),
  );

  server.registerTool(
    "get_message",
    {
      title: "Get Message",
      description:
        "Read-only fetch of one local message body. bodyStatus is full | partial | unavailable — partial means headers/text only, never treated as complete. Long bodies are truncated; use offset to continue.",
      inputSchema: {
        id: z.number().int().positive().describe("messages.ROWID"),
        offset: z.number().int().min(0).optional().describe("Character offset into the decoded body"),
        maxChars: z.number().int().min(1).max(20000).optional(),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      withSession((session) =>
        getMessage(session.index, session.store, args.id, {
          offset: args.offset,
          maxBodyChars: args.maxChars ?? DEFAULT_BODY_CHARS,
        }),
      ),
  );

  server.registerTool(
    "get_thread",
    {
      title: "Get Thread",
      description:
        "Read-only reconstruction of a conversation via conversation_id. Returns metadata rows only (no full bodies). Capped.",
      inputSchema: {
        id: z.number().int().positive().describe("Any message ROWID in the thread"),
        limit: limitSchema,
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      withSession((session) =>
        getThread(session.index, session.store, args.id, {
          limit: args.limit ?? MCP_DEFAULT_LIMIT,
        }),
      ),
  );

  server.registerTool(
    "list_mailboxes",
    {
      title: "List Mailboxes",
      description: "Read-only list of local mailboxes from the envelope index.",
      annotations: READ_ONLY,
    },
    async () => withSession((session) => ({ mailboxes: listMailboxes(session.index) })),
  );

  server.registerTool(
    "list_accounts",
    {
      title: "List Accounts",
      description: "Read-only list of accounts parsed from mailboxes.url.",
      annotations: READ_ONLY,
    },
    async () => withSession((session) => ({ accounts: listAccounts(session.index) })),
  );

  return server;
}

export async function startStdioServer(): Promise<void> {
  const server = createMailServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// basename, not endsWith: "calendar-server.ts" also ends in "server.ts", so a
// suffix test starts the *mail* server whenever the calendar server is the
// entry point and anything pulls this module in — two servers on one stdio.
const entry = basename(process.argv[1] ?? "");
if (entry === "server.ts" || entry === "server.js") {
  startStdioServer().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
