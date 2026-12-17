//
//  schema.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 17/12/2026.
//

import type { ReadOnlyIndex } from "../db.ts";

/**
 * Every column this code reads, per table. Verified against Beeper Desktop
 * 4.3.418. `text_content` is named but not relied on for display: on that
 * build it is empty for every row and the text sits in `message` JSON.
 */
const REQUIRED_COLUMNS: Record<string, readonly string[]> = {
  threads: ["threadID", "accountID", "thread", "timestamp", "is_label", "room_type"],
  participants: ["room_id", "id", "full_name", "nickname", "is_self", "is_network_bot", "has_exited"],
  mx_room_messages: [
    "id",
    "roomID",
    "eventID",
    "senderContactID",
    "timestamp",
    "isEdited",
    "isDeleted",
    "inReplyToID",
    "type",
    "isSentByMe",
    "message",
    "text_content",
  ],
  mx_room_messages_fts: ["text_content"],
  mx_room_messages_fts_pending: ["message_id"],
};

/** Names what is missing rather than guessing at a changed layout. */
export function assertKnownBeeperSchema(index: ReadOnlyIndex): void {
  const tables = new Set(
    index.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => row.name),
  );
  const missingTables = Object.keys(REQUIRED_COLUMNS).filter((name) => !tables.has(name));
  if (missingTables.length > 0) {
    throw new Error(
      `Unknown Beeper schema: missing tables ${missingTables.join(", ")}. Refusing to guess column meanings.`,
    );
  }
  // The authorizer denies PRAGMA, so a LIMIT 0 prepare is how a missing
  // column is detected without reading a row.
  const missing: string[] = [];
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    for (const column of columns) {
      try {
        index.all(`SELECT "${column}" FROM "${table}" LIMIT 0`);
      } catch {
        missing.push(`${table}.${column}`);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(`Unknown Beeper schema: missing ${missing.join(", ")}. Refusing to guess column meanings.`);
  }
}

export function wrapBeeperError(error: unknown, fallback: string): Error {
  const err = error as { message?: string; code?: string };
  const message = err.message ?? String(error);
  const code = err.code ?? "";
  if (code === "SQLITE_BUSY" || /locked|SQLITE_BUSY/i.test(message)) {
    return new Error(`Beeper database is locked or busy. ${message}`);
  }
  if (code === "EACCES" || code === "EPERM" || /permission denied|unable to open/i.test(message)) {
    return new Error(
      `Cannot read the Beeper store (${message}). Grant Full Disk Access to the terminal / Node / MCP host.`,
    );
  }
  if (code === "ENOENT" || message.startsWith("Unknown Beeper schema") || message.startsWith("Refusing")) {
    return new Error(message);
  }
  return new Error(`${fallback}: ${message}`);
}
