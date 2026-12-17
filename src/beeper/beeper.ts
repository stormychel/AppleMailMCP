//
//  beeper.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 17/12/2026.
//

import type { ReadOnlyIndex } from "../db.ts";
import { clampLimit, escapeLike, likeContains, NOT_FOUND_LOCALLY } from "../format.ts";

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 1000;
const MAX_NAMED_PARTICIPANTS = 20;
const SNIPPET_CHARS = 300;

const LOCAL_ONLY_NOTE =
  "Results are from Beeper Desktop's local index on this Mac only. A zero-result search means not found locally.";

/** Beeper's own Matrix server; its chats are Beeper chats rather than a bridged network. */
const BEEPER_ACCOUNT = "hungryserv";

/**
 * Reactions and hidden events are not messages a person reads, and a deleted
 * message keeps its row. The same filter backs idx_mx_messages_timestamp_visible.
 */
const VISIBLE = `m.type NOT IN ('HIDDEN', 'REACTION') AND m.isDeleted = 0`;

/** Spaces are folders of chats, and labels are Beeper's inbox filters; neither is a chat. */
const IS_CHAT = `coalesce(t.is_label, 0) = 0 AND coalesce(t.room_type, '') <> 'm.space'`;

/** Message text: text_content when Beeper fills it, else the `text` of the message JSON. */
const TEXT = `coalesce(nullif(m.text_content, ''), json_extract(m.message, '$.text'))`;

/**
 * The other people in a chat, as one char(31)-joined string: a DM usually has
 * no title, so this is what names it. Network bots and people who left are not
 * counted.
 */
const OTHERS = (room: string) => `(
  SELECT group_concat(name, char(31)) FROM (
    SELECT coalesce(nullif(p.full_name, ''), nullif(p.nickname, ''), p.id) AS name
    FROM participants p
    WHERE p.room_id = ${room} AND coalesce(p.is_self, 0) = 0
      AND coalesce(p.is_network_bot, 0) = 0 AND coalesce(p.has_exited, 0) = 0
    ORDER BY name
    LIMIT ${MAX_NAMED_PARTICIPANTS}
  )
)`;

const SENDER = `(
  SELECT coalesce(nullif(p.full_name, ''), nullif(p.nickname, ''))
  FROM participants p WHERE p.room_id = m.roomID AND p.id = m.senderContactID
)`;

/** linkedin.<id> → linkedin, hungryserv → beeper, $other → other. */
export function networkOf(accountID: string | null): string | null {
  if (!accountID) return null;
  if (accountID === BEEPER_ACCOUNT) return "beeper";
  return accountID.replace(/^\$/, "").split(".")[0] || accountID;
}

function networkClause(network: string, column: string, params: unknown[]): string {
  const raw = network.trim().toLowerCase();
  const account = raw === "beeper" ? BEEPER_ACCOUNT : raw;
  params.push(account, `${escapeLike(account)}.%`, `$${account}`);
  return `(lower(${column}) = ? OR lower(${column}) LIKE ? ESCAPE '#' OR lower(${column}) = ?)`;
}

function iso(ms: number | null): string | null {
  return ms ? new Date(ms).toISOString() : null;
}

function splitNames(joined: string | null): string[] {
  return joined ? joined.split("\u001f") : [];
}

function chatName(title: string | null, others: string[]): string | null {
  return title || (others.length > 0 ? others.join(", ") : null);
}

/** Bounds in unix seconds, as parseDateInput returns them. */
export type DateBounds = { after?: number; before?: number };

export type ChatRow = {
  id: string;
  name: string | null;
  title: string | null;
  network: string | null;
  type: string | null;
  participants: string[];
  unreadCount: number;
  markedUnread: boolean;
  lowPriority: boolean;
  lastActivity: string | null;
};

type ChatDbRow = {
  id: string;
  accountID: string | null;
  timestamp: number | null;
  title: string | null;
  type: string | null;
  unread: number | null;
  markedUnread: number | null;
  lowPriority: number | null;
  others: string | null;
};

const CHAT_SELECT = `
  SELECT t.threadID AS id, t.accountID, t.timestamp,
    json_extract(t.thread, '$.title') AS title,
    json_extract(t.thread, '$.type') AS type,
    json_extract(t.thread, '$.unreadCount') AS unread,
    json_extract(t.thread, '$.isMarkedUnread') AS markedUnread,
    json_extract(t.thread, '$.isLowPriority') AS lowPriority,
    ${OTHERS("t.threadID")} AS others
  FROM threads t`;

function toChat(row: ChatDbRow): ChatRow {
  const participants = splitNames(row.others);
  return {
    id: row.id,
    name: chatName(row.title, participants),
    title: row.title || null,
    network: networkOf(row.accountID),
    type: row.type,
    participants,
    unreadCount: row.unread ?? 0,
    markedUnread: Boolean(row.markedUnread),
    lowPriority: Boolean(row.lowPriority),
    lastActivity: iso(row.timestamp),
  };
}

export function listChats(
  index: ReadOnlyIndex,
  options: { network?: string; query?: string; limit?: number } = {},
): { count: number; limit: number; snapshot: boolean; note: string; chats: ChatRow[] } {
  const limit = clampLimit(options.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const where = [IS_CHAT];
  const params: unknown[] = [];
  if (options.network) {
    where.push(networkClause(options.network, "t.accountID", params));
  }
  if (options.query) {
    const like = likeContains(options.query);
    where.push(`(json_extract(t.thread, '$.title') LIKE ? ESCAPE '#' OR EXISTS (
      SELECT 1 FROM participants p WHERE p.room_id = t.threadID AND coalesce(p.is_self, 0) = 0
        AND (p.full_name LIKE ? ESCAPE '#' OR p.nickname LIKE ? ESCAPE '#')))`);
    params.push(like, like, like);
  }
  params.push(limit);
  const chats = index
    .all<ChatDbRow>(`${CHAT_SELECT} WHERE ${where.join(" AND ")} ORDER BY t.timestamp DESC, t.threadID LIMIT ?`, params)
    .map(toChat);
  return {
    count: chats.length,
    limit,
    snapshot: index.openedViaSnapshot,
    note: chats.length === 0 ? NOT_FOUND_LOCALLY : LOCAL_ONLY_NOTE,
    chats,
  };
}

export type MessageRow = {
  id: string;
  chatId: string;
  time: string | null;
  sender: string | null;
  fromMe: boolean;
  type: string;
  text: string | null;
  attachments: { name: string | null; mimeType: string | null }[];
  replyTo: string | null;
  edited: boolean;
};

type MessageDbRow = {
  rowid: number;
  eventID: string;
  roomID: string;
  timestamp: number;
  senderContactID: string;
  sender: string | null;
  isSentByMe: number;
  type: string;
  text: string | null;
  attachments: string | null;
  inReplyToID: string | null;
  isEdited: number;
};

const MESSAGE_COLUMNS = `m.id AS rowid, m.eventID, m.roomID, m.timestamp, m.senderContactID, ${SENDER} AS sender,
    m.isSentByMe, m.type, ${TEXT} AS text, json_extract(m.message, '$.attachments') AS attachments,
    m.inReplyToID, m.isEdited`;

const MESSAGE_SELECT = `SELECT ${MESSAGE_COLUMNS} FROM mx_room_messages m`;

/** The same row plus what a search hit needs to say which chat it is from. */
const SEARCH_SELECT = `SELECT ${MESSAGE_COLUMNS},
    json_extract(t.thread, '$.title') AS title, ${OTHERS("m.roomID")} AS others, t.accountID
  FROM mx_room_messages m LEFT JOIN threads t ON t.threadID = m.roomID`;

function toMessage(row: MessageDbRow, maxChars?: number): MessageRow {
  let attachments: MessageRow["attachments"] = [];
  try {
    const parsed = row.attachments ? JSON.parse(row.attachments) : [];
    if (Array.isArray(parsed)) {
      attachments = parsed.map((a) => ({ name: a?.fileName ?? null, mimeType: a?.mimeType ?? null }));
    }
  } catch {
    // An attachment list that is not JSON is left out rather than failing the call.
  }
  const text = row.text || null;
  return {
    id: row.eventID,
    chatId: row.roomID,
    time: iso(row.timestamp),
    // Beeper rarely names the account owner in participants; "me" reads better than a Matrix id.
    sender: row.sender ?? (row.isSentByMe ? "me" : row.senderContactID),
    fromMe: Boolean(row.isSentByMe),
    type: row.type,
    text: text !== null && maxChars !== undefined && text.length > maxChars ? text.slice(0, maxChars) + "…" : text,
    attachments,
    replyTo: row.inReplyToID || null,
    edited: Boolean(row.isEdited),
  };
}

/**
 * A phrase query with a prefix on its last token, so "invo" finds "invoice".
 * Quoting the whole input keeps FTS5 operators (AND, NEAR, *, :) inert.
 * Null when nothing in it is a token FTS5 would index.
 */
export function ftsPhrase(text: string): string | null {
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  return `"${text.trim().replace(/"/g, '""')}" *`;
}

export type SearchOptions = DateBounds & {
  text?: string;
  chatId?: string;
  network?: string;
  fromMe?: boolean;
  limit?: number;
};

/**
 * Newest first. Text goes through Beeper's FTS5 index; rows Beeper has not
 * indexed yet are listed in mx_room_messages_fts_pending, and those are
 * matched with LIKE so a message that has just arrived is not missed.
 */
export function searchMessages(
  index: ReadOnlyIndex,
  options: SearchOptions = {},
): { count: number; limit: number; snapshot: boolean; note: string; messages: (MessageRow & { chatName: string | null; network: string | null })[] } {
  const limit = clampLimit(options.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const where = [VISIBLE];
  const params: unknown[] = [];
  const text = options.text?.trim();
  if (text) {
    const phrase = ftsPhrase(text);
    const pendingLike = `(m.id IN (SELECT message_id FROM mx_room_messages_fts_pending) AND ${TEXT} LIKE ? ESCAPE '#')`;
    if (phrase) {
      where.push(
        `(m.id IN (SELECT rowid FROM mx_room_messages_fts WHERE mx_room_messages_fts MATCH ?) OR ${pendingLike})`,
      );
      params.push(phrase, likeContains(text));
    } else {
      // Punctuation only: FTS5 indexes none of it, so a scan is the only way.
      where.push(`${TEXT} LIKE ? ESCAPE '#'`);
      params.push(likeContains(text));
    }
  }
  if (options.chatId) {
    where.push(`m.roomID = ?`);
    params.push(options.chatId);
  }
  if (options.network) {
    where.push(networkClause(options.network, "t.accountID", params));
  }
  if (options.fromMe !== undefined) {
    where.push(`m.isSentByMe = ?`);
    params.push(options.fromMe ? 1 : 0);
  }
  if (options.after !== undefined) {
    where.push(`m.timestamp >= ?`);
    params.push(options.after * 1000);
  }
  if (options.before !== undefined) {
    where.push(`m.timestamp <= ?`);
    params.push(options.before * 1000);
  }
  params.push(limit);
  const rows = index.all<MessageDbRow & { title: string | null; others: string | null; accountID: string | null }>(
    `${SEARCH_SELECT} WHERE ${where.join(" AND ")} ORDER BY m.timestamp DESC, m.id DESC LIMIT ?`,
    params,
  );
  const messages = rows.map((row) => ({
    ...toMessage(row, SNIPPET_CHARS),
    chatName: chatName(row.title, splitNames(row.others)),
    network: networkOf(row.accountID),
  }));
  return {
    count: messages.length,
    limit,
    snapshot: index.openedViaSnapshot,
    note: messages.length === 0 ? NOT_FOUND_LOCALLY : LOCAL_ONLY_NOTE,
    messages,
  };
}

function encodeCursor(row: MessageDbRow): string {
  return `${row.timestamp}:${row.rowid}`;
}

export function decodeCursor(token: string): { timestamp: number; rowid: number } {
  const match = /^(-?\d+):(\d+)$/.exec(token);
  const timestamp = match ? Number(match[1]) : NaN;
  const rowid = match ? Number(match[2]) : NaN;
  if (!Number.isSafeInteger(timestamp) || !Number.isSafeInteger(rowid)) {
    throw new Error(`Malformed cursor: ${token}. Pass back the nextCursor a previous call returned.`);
  }
  return { timestamp, rowid };
}

/** One chat, oldest first, paged backwards from the newest message. */
export function getConversation(
  index: ReadOnlyIndex,
  chatId: string,
  options: { limit?: number; before?: number; cursor?: { timestamp: number; rowid: number }; maxChars?: number } = {},
): { chat: ChatRow; count: number; limit: number; snapshot: boolean; nextCursor: string | null; messages: MessageRow[] } {
  const limit = clampLimit(options.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const chat = index.get<ChatDbRow>(`${CHAT_SELECT} WHERE t.threadID = ?`, [chatId]);
  if (!chat) {
    throw new Error(`Chat ${chatId} ${NOT_FOUND_LOCALLY}. Use an id from list_chats.`);
  }
  const where = [VISIBLE, `m.roomID = ?`];
  const params: unknown[] = [chatId];
  if (options.cursor) {
    where.push(`(m.timestamp < ? OR (m.timestamp = ? AND m.id < ?))`);
    params.push(options.cursor.timestamp, options.cursor.timestamp, options.cursor.rowid);
  }
  if (options.before !== undefined) {
    where.push(`m.timestamp <= ?`);
    params.push(options.before * 1000);
  }
  params.push(limit + 1);
  const rows = index.all<MessageDbRow>(
    `${MESSAGE_SELECT} WHERE ${where.join(" AND ")} ORDER BY m.timestamp DESC, m.id DESC LIMIT ?`,
    params,
  );
  const hasOlder = rows.length > limit;
  const page = rows.slice(0, limit);
  const oldest = page[page.length - 1];
  return {
    chat: toChat(chat),
    count: page.length,
    limit,
    snapshot: index.openedViaSnapshot,
    nextCursor: hasOlder && oldest ? encodeCursor(oldest) : null,
    messages: page.reverse().map((row) => toMessage(row, options.maxChars)),
  };
}
