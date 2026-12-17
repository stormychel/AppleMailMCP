#!/usr/bin/env node
//
//  beeper-server.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 17/12/2026.
//

import "./node-check.ts";
import { fenceBody, markUntrusted, untrustedNonce, BEEPER_NOTICE, BEEPER_TAG } from "./untrusted.ts";
import { basename } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { reportHealth } from "./health.ts";
import { parseDateInput } from "./format.ts";
import { beeperRootForHome, findBeeperStore } from "./beeper/store.ts";
import { decodeCursor, getConversation, listChats, searchMessages, type MessageRow } from "./beeper/beeper.ts";
import { openBeeperSession, type BeeperSession } from "./beeper/session.ts";

export const MCP_DEFAULT_LIMIT = 20;
export const MCP_MAX_LIMIT = 50;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const limitSchema = z.number().int().min(1).max(MCP_MAX_LIMIT).optional();

/** One nonce per call: every fence in a result shares it. */
function fenceAll<T extends MessageRow>(messages: T[]): T[] {
  const nonce = untrustedNonce();
  return messages.map((m) => ({ ...m, text: fenceBody(m.text, nonce, BEEPER_TAG) }));
}

export function createBeeperServer(
  sessionFactory: () => BeeperSession = () => openBeeperSession(),
): McpServer {
  const server = new McpServer({
    name: "applebeeper",
    version: "0.1.0",
    title: "Beeper (read-only)",
  });

  const withSession = async (fn: (session: BeeperSession) => unknown) => {
    // Opening is inside the try, as in the other servers: a missing store or a
    // schema Beeper has changed comes back in the same {error: ...} envelope.
    let session: BeeperSession | null = null;
    try {
      session = sessionFactory();
      const result = fn(session);
      return { content: [{ type: "text" as const, text: JSON.stringify(markUntrusted(result as object, BEEPER_NOTICE), null, 2) }] };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        content: [{ type: "text" as const, text: JSON.stringify(markUntrusted({ error: message }, BEEPER_NOTICE), null, 2) }],
      };
    } finally {
      session?.close();
    }
  };

  server.registerTool(
    "list_chats",
    {
      title: "List Chats",
      description:
        "Read-only list of Beeper chats on this Mac (LinkedIn, X, WhatsApp, Signal and the other bridged " +
        "networks, plus Beeper's own), most recently active first, with network, participants and unread " +
        "count. A DM without a title is named after the other participants. Use the returned id with " +
        "get_conversation or as the chatId of search_messages.",
      inputSchema: {
        network: z.string().optional().describe("Network, e.g. linkedin, twitter, whatsapp, beeper"),
        query: z.string().optional().describe("Chat title or participant name substring"),
        limit: limitSchema.describe(`Max rows (default ${MCP_DEFAULT_LIMIT}, cap ${MCP_MAX_LIMIT})`),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      withSession((session) =>
        listChats(session.index, { network: args.network, query: args.query, limit: args.limit ?? MCP_DEFAULT_LIMIT }),
      ),
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search Messages",
      description:
        "Read-only search of Beeper messages on this Mac, newest first, through Beeper's own full-text " +
        "index (whole words, the last one matched as a prefix) plus a substring match on messages it has " +
        "not indexed yet. Reactions, hidden events and deleted messages are left out. Text comes back " +
        "cut to a snippet; use get_conversation for the full text. A zero-result search means not found " +
        "locally: Beeper keeps only what it has synced to this Mac. Results are capped; page with before.",
      inputSchema: {
        text: z.string().optional().describe("Words to find in the message text"),
        chatId: z.string().optional().describe("Chat id from list_chats"),
        network: z.string().optional().describe("Network, e.g. linkedin, twitter, whatsapp, beeper"),
        fromMe: z.boolean().optional().describe("true for messages you sent, false for received"),
        after: z.string().optional().describe("Lower bound: ISO-8601, YYYYMMDD, or a unix epoch of 9+ digits"),
        before: z.string().optional().describe("Upper bound, inclusive: ISO-8601, YYYYMMDD, or a unix epoch"),
        limit: limitSchema.describe(`Max rows (default ${MCP_DEFAULT_LIMIT}, cap ${MCP_MAX_LIMIT})`),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      withSession((session) => {
        const result = searchMessages(session.index, {
          text: args.text,
          chatId: args.chatId,
          network: args.network,
          fromMe: args.fromMe,
          after: args.after ? parseDateInput(args.after) : undefined,
          before: args.before ? parseDateInput(args.before) : undefined,
          limit: args.limit ?? MCP_DEFAULT_LIMIT,
        });
        return { ...result, messages: fenceAll(result.messages) };
      }),
  );

  server.registerTool(
    "get_conversation",
    {
      title: "Get Conversation",
      description:
        "Read-only transcript of one Beeper chat, oldest first, with sender, time, type, full text, " +
        "attachment names, the id of the message replied to and an edited flag. To page backwards, pass " +
        "the returned nextCursor back as cursor; it is null once the chat's first message is in the page. " +
        "Capped.",
      inputSchema: {
        chatId: z.string().describe("Chat id, as returned by list_chats"),
        cursor: z.string().optional().describe("Opaque token from a previous call's nextCursor"),
        before: z
          .string()
          .optional()
          .describe("Coarse inclusive upper bound (ISO-8601, YYYYMMDD or unix epoch). For paging, use cursor"),
        maxChars: z.number().int().min(1).max(20000).optional().describe("Truncate each message to this length"),
        limit: limitSchema.describe(`Max rows (default ${MCP_DEFAULT_LIMIT}, cap ${MCP_MAX_LIMIT})`),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      withSession((session) => {
        const conversation = getConversation(session.index, args.chatId, {
          limit: args.limit ?? MCP_DEFAULT_LIMIT,
          before: args.before ? parseDateInput(args.before) : undefined,
          cursor: args.cursor ? decodeCursor(args.cursor) : undefined,
          maxChars: args.maxChars,
        });
        return { ...conversation, messages: fenceAll(conversation.messages) };
      }),
  );

  return server;
}

export async function startStdioServer(): Promise<void> {
  // Which app started this server, and whether its store opened under it (#99).
  reportHealth("beeper", () => findBeeperStore().dbPath, beeperRootForHome());
  const server = createBeeperServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// basename, not endsWith: a suffix test would start this server whenever
// another *-server.ts is the entry point and anything pulls this module in.
const entry = basename(process.argv[1] ?? "");
if (entry === "beeper-server.ts" || entry === "beeper-server.js") {
  startStdioServer().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
