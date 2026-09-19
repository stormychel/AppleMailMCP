#!/usr/bin/env node
//
//  reminders-server.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import { basename } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { parseRangeBound } from "./calendar/format.ts";
import { getReminder, listReminderLists, searchReminders } from "./reminders/reminders.ts";
import { openRemindersSession, type RemindersSession } from "./reminders/session.ts";

export const MCP_DEFAULT_LIMIT = 20;
export const MCP_MAX_LIMIT = 50;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const limitSchema = z.number().int().min(1).max(MCP_MAX_LIMIT).optional();

export function createRemindersServer(
  sessionFactory: () => RemindersSession = () => openRemindersSession(),
): McpServer {
  const server = new McpServer({
    name: "applereminders",
    version: "0.5.0",
    title: "Apple Reminders (read-only)",
  });

  const withSession = async (fn: (session: RemindersSession) => Promise<unknown> | unknown) => {
    // Opening is inside the try for the same reason as the other servers: a
    // locked store or a missing Full Disk Access grant has to come back in the
    // same {error: ...} envelope as every other failure.
    let session: RemindersSession | null = null;
    try {
      session = sessionFactory();
      const result = await fn(session);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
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
    "list_reminder_lists",
    {
      title: "List Reminder Lists",
      description:
        "Read-only list of the Reminders lists on this Mac, across every account, with open and " +
        "completed counts. Use a returned id or name as the list filter of search_reminders.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => withSession((session) => listReminderLists(session)),
  );

  server.registerTool(
    "search_reminders",
    {
      title: "Search Reminders",
      description:
        "Read-only search of Apple Reminders on this Mac, across every account. Returns open reminders " +
        "unless status says otherwise, soonest due first (undated last); completed ones come back most " +
        "recently completed first. An all-day dueDate is a plain YYYY-MM-DD date, a timed one an ISO " +
        "instant with its timeZone. A zero-result search means not found locally. Notes come back as a " +
        "snippet; use get_reminder for the full text and subtasks. Results are capped.",
      inputSchema: {
        text: z.string().optional().describe("Substring of the title or notes, case-insensitive"),
        list: z.string().optional().describe("List name substring, or a list id from list_reminder_lists"),
        status: z
          .enum(["open", "completed", "all"])
          .optional()
          .describe("Default open"),
        dueFrom: z
          .string()
          .optional()
          .describe("Due on or after: a bare date means the start of that local day; ISO-8601 or YYYYMMDD"),
        dueTo: z
          .string()
          .optional()
          .describe("Due on or before: a bare date means the end of that local day; ISO-8601 or YYYYMMDD"),
        flagged: z.boolean().optional().describe("true for flagged reminders only, false for unflagged"),
        limit: limitSchema.describe(`Max rows (default ${MCP_DEFAULT_LIMIT}, cap ${MCP_MAX_LIMIT})`),
      },
      annotations: READ_ONLY,
    },
    async (args) =>
      withSession((session) =>
        searchReminders(session, {
          text: args.text,
          list: args.list,
          status: args.status,
          dueFrom: args.dueFrom ? parseRangeBound(args.dueFrom, "from") : undefined,
          dueTo: args.dueTo ? parseRangeBound(args.dueTo, "to") : undefined,
          flagged: args.flagged,
          limit: args.limit ?? MCP_DEFAULT_LIMIT,
        }),
      ),
  );

  server.registerTool(
    "get_reminder",
    {
      title: "Get Reminder",
      description:
        "Read-only fetch of one reminder in full: notes, list, account, dates, priority, flag and its " +
        "subtasks. Takes the id returned by search_reminders.",
      inputSchema: {
        id: z.string().describe("Reminder id (a UUID) from search_reminders"),
      },
      annotations: READ_ONLY,
    },
    async (args) => withSession((session) => getReminder(session, args.id)),
  );

  return server;
}

export async function startStdioServer(): Promise<void> {
  const server = createRemindersServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// basename, not endsWith: a suffix test would start this server whenever
// another *-server.ts is the entry point and anything pulls this module in.
const entry = basename(process.argv[1] ?? "");
if (entry === "reminders-server.ts" || entry === "reminders-server.js") {
  startStdioServer().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
