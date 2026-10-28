//
//  store-ids.ts
//  AppleMailMCP
//
//  The read servers identify reminder lists, reminders, and events with the
//  ids stored in Reminders' and Calendar's own databases. EventKit often uses
//  a different id for the same item. This module reads those databases
//  read-only and returns the other ids (and, for an iCloud list, the list
//  name) so a write can still find the item.
//
//  A list that lives only in the local store is not given its name. EventKit
//  hides On My Mac lists while iCloud Reminders is on, and a shared name
//  would otherwise land the write on a different list.
//

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type AliasKind = "list" | "reminder" | "calendar" | "event";

export type TargetChoice = {
  title: string;
  id: string;
  source?: string;
};

const NAME_COLUMNS = ["ZNAME", "ZNAME1", "ZNAME2", "ZTITLE", "title", "summary", "name"];
const LIST_ENTITIES = new Set(["REMCDList", "REMCDBaseList"]);
const REMINDER_ENTITIES = new Set(["REMCDReminder"]);

type Column = { name: string; type: string; pk: boolean };

function safeIdent(value: string): string | null {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : null;
}

function asText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function same(left: string, right: string): boolean {
  return left.localeCompare(right, undefined, { sensitivity: "accent" }) === 0;
}

function reminderDirs(home: string): string[] {
  return [
    join(home, "Library/Group Containers/group.com.apple.reminders/Container_v1/Stores"),
    join(home, "Library/Reminders/Container_v1/Stores"),
  ];
}

function calendarFiles(home: string): string[] {
  return [
    join(home, "Library/Group Containers/group.com.apple.calendar/Calendar.sqlitedb"),
    join(home, "Library/Calendars/Calendar.sqlitedb"),
  ];
}

function sqliteFiles(dir: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".sqlite") && !name.endsWith("-shm") && !name.endsWith("-wal"))
    .map((name) => join(dir, name));
}

function openReadOnly(path: string): DatabaseSync | null {
  try {
    return new DatabaseSync(path, { readOnly: true, timeout: 250 });
  } catch {
    return null;
  }
}

function columnsOf(db: DatabaseSync, table: string): Column[] {
  const ident = safeIdent(table);
  if (!ident) return [];
  try {
    const rows = db.prepare(`PRAGMA table_info(${ident})`).all() as Array<Record<string, unknown>>;
    return rows
      .map((row) => ({
        name: asText(row.name),
        type: asText(row.type).toUpperCase(),
        pk: row.pk === 1 || row.pk === "1",
      }))
      .filter((column) => column.name && safeIdent(column.name));
  } catch {
    return [];
  }
}

function tablesOf(db: DatabaseSync): string[] {
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<Record<string, unknown>>;
    return rows.map((row) => asText(row.name)).filter((name) => safeIdent(name));
  } catch {
    return [];
  }
}

function entityIds(db: DatabaseSync, wanted: ReadonlySet<string>): number[] {
  if (!tablesOf(db).includes("Z_PRIMARYKEY")) return [];
  const columns = columnsOf(db, "Z_PRIMARYKEY");
  if (!columns.some((column) => column.name === "Z_ENT") || !columns.some((column) => column.name === "Z_NAME")) {
    return [];
  }
  try {
    const rows = db.prepare("SELECT Z_ENT, Z_NAME FROM Z_PRIMARYKEY").all() as Array<Record<string, unknown>>;
    const ids: number[] = [];
    for (const row of rows) {
      const name = asText(row.Z_NAME);
      const ent = typeof row.Z_ENT === "number" ? row.Z_ENT : Number(row.Z_ENT);
      if (wanted.has(name) && Number.isInteger(ent)) ids.push(ent);
    }
    return ids;
  } catch {
    return [];
  }
}

function isIdColumn(column: Column): boolean {
  if (/INT/i.test(column.type)) return false;
  return /(IDENTIFIER|UUID|EXTERNAL)/i.test(column.name) && !/^Z_/.test(column.name);
}

/** CalendarItem.ROWID and Reminders Z_PK. These are the numeric ids the read tools return. */
function isRowKey(column: Column): boolean {
  const name = column.name.toUpperCase();
  const named = name === "ROWID" || name === "Z_PK" || name === "_ROWID_";
  const integer = column.type === "" || /INT/i.test(column.type);
  if (!integer) return false;
  return named || column.pk;
}

function nameColumns(columns: Column[]): string[] {
  const have = new Set(columns.map((column) => column.name));
  return NAME_COLUMNS.filter((name) => have.has(name));
}

function rowName(row: Record<string, unknown>, names: string[]): string {
  for (const column of names) {
    const value = asText(row[column]);
    if (value) return value;
  }
  return "";
}

function rowIds(row: Record<string, unknown>, ids: string[]): string[] {
  const found: string[] = [];
  for (const column of ids) {
    const value = asText(row[column]);
    // Numeric row ids are lookup keys, not EventKit identifiers.
    if (!value || /^\d+$/.test(value)) continue;
    found.push(value);
  }
  return found;
}

type Hit = { ids: string[]; name: string };

function queryTable(
  db: DatabaseSync,
  table: string,
  needle: string,
  entityFilter: number[],
): Hit[] {
  const columns = columnsOf(db, table);
  const ids = columns.filter(isIdColumn).map((column) => column.name);
  const names = nameColumns(columns);
  const rowKeys = /^\d+$/.test(needle) ? columns.filter(isRowKey).map((column) => column.name) : [];
  if (ids.length === 0 && rowKeys.length === 0) return [];
  const selected = [...new Set([...names, ...ids, "ZMARKEDFORDELETION", "Z_ENT"].filter((name) => columns.some((column) => column.name === name)))];
  const clauses = [
    ...[...ids, ...names].map((column) => `lower(${column}) = lower(?)`),
    ...rowKeys.map((column) => `CAST(${column} AS TEXT) = ?`),
  ];
  const where = [`(${clauses.join(" OR ")})`];
  if (columns.some((column) => column.name === "ZMARKEDFORDELETION")) {
    where.push("(ZMARKEDFORDELETION IS NULL OR ZMARKEDFORDELETION = 0)");
  }
  if (entityFilter.length > 0 && columns.some((column) => column.name === "Z_ENT")) {
    where.push(`Z_ENT IN (${entityFilter.join(",")})`);
  }
  const params = clauses.map(() => needle);
  try {
    const rows = db.prepare(`SELECT ${selected.join(", ")} FROM ${table} WHERE ${where.join(" AND ")} LIMIT 8`).all(...params) as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({ ids: rowIds(row, ids), name: rowName(row, names) }));
  } catch {
    return [];
  }
}

function listTables(db: DatabaseSync): string[] {
  const tables = tablesOf(db);
  const dedicated = tables.filter((table) => /LIST/i.test(table) && !/SMART/i.test(table));
  if (tables.includes("ZREMCDOBJECT") && entityIds(db, LIST_ENTITIES).length > 0) dedicated.push("ZREMCDOBJECT");
  return [...new Set(dedicated)];
}

function reminderTables(db: DatabaseSync): string[] {
  const tables = tablesOf(db);
  const dedicated = tables.filter((table) => /REMINDER/i.test(table) && !/LIST/i.test(table));
  if (tables.includes("ZREMCDOBJECT") && entityIds(db, REMINDER_ENTITIES).length > 0) dedicated.push("ZREMCDOBJECT");
  return [...new Set(dedicated)];
}

function hitsFor(path: string, needle: string, kind: AliasKind): Hit[] {
  const db = openReadOnly(path);
  if (!db) return [];
  try {
    if (kind === "list") {
      const ents = entityIds(db, LIST_ENTITIES);
      return listTables(db).flatMap((table) => queryTable(db, table, needle, table === "ZREMCDOBJECT" ? ents : []));
    }
    if (kind === "reminder") {
      const ents = entityIds(db, REMINDER_ENTITIES);
      return reminderTables(db).flatMap((table) => queryTable(db, table, needle, table === "ZREMCDOBJECT" ? ents : []));
    }
    if (kind === "event") {
      return tablesOf(db)
        .filter((table) => table.toLowerCase() === "calendaritem")
        .flatMap((table) => queryTable(db, table, needle, []));
    }
    return tablesOf(db)
      .filter((table) => table.toLowerCase() === "calendar")
      .flatMap((table) => queryTable(db, table, needle, []));
  } finally {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
}

function pushUnique(into: string[], value: string, needle: string): void {
  if (!value || same(value, needle)) return;
  if (into.some((item) => same(item, value))) return;
  into.push(value);
}

export function readAliases(home: string, needle: string, kind: AliasKind): string[] {
  const trimmed = needle.trim();
  if (!trimmed || trimmed.length > 1024) return [];
  const files =
    kind === "list" || kind === "reminder"
      ? reminderDirs(home).flatMap((dir) => sqliteFiles(dir))
      : calendarFiles(home);
  const aliases: string[] = [];
  for (const path of files) {
    const local = /(?:^|\/)Data-local\.sqlite$/.test(path);
    let hits: Hit[] = [];
    try {
      hits = hitsFor(path, trimmed, kind);
    } catch {
      hits = [];
    }
    for (const hit of hits) {
      for (const id of hit.ids) pushUnique(aliases, id, trimmed);
      const includeName = (kind === "list" && !local) || kind === "calendar";
      if (includeName) pushUnique(aliases, hit.name, trimmed);
    }
  }
  return aliases.slice(0, 8);
}

function plural(kind: "calendar" | "reminder list"): string {
  return kind === "calendar" ? "calendars" : "reminder lists";
}

export function formatTargetMiss(kind: "calendar" | "reminder list", needle: string, choices: readonly TargetChoice[]): string {
  const shown = choices.slice(0, 12).map((choice) => {
    const source = choice.source ? `, ${choice.source}` : "";
    return `${choice.title} [id ${choice.id}${source}]`;
  });
  const extra = choices.length > 12 ? `, and ${choices.length - 12} more` : "";
  const list = shown.length > 0 ? `Writable ${plural(kind)}: ${shown.join(", ")}${extra}.` : `EventKit has no writable ${plural(kind)}.`;
  const local =
    kind === "reminder list"
      ? " A list that exists only On My Mac is not visible to EventKit while iCloud Reminders is on."
      : "";
  return `No ${kind} matches "${needle}". ${list}${local}`;
}

export function formatAmbiguous(kind: "calendar" | "reminder list", needle: string, choices: readonly TargetChoice[]): string {
  const shown = choices.slice(0, 12).map((choice) => {
    const source = choice.source ? `, ${choice.source}` : "";
    return `${choice.title} [id ${choice.id}${source}]`;
  });
  return `More than one ${kind} is named "${needle}". Pass an EventKit id. ${shown.join(", ")}.`;
}
