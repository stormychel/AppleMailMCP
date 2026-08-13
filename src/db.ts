//
//  db.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync, constants } from "node:sqlite";
import { isInsideLiveMailStore } from "./store.ts";

const READ_ACTIONS = new Set<number>([
  constants.SQLITE_SELECT,
  constants.SQLITE_READ,
  constants.SQLITE_FUNCTION,
  constants.SQLITE_RECURSIVE,
]);

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 1000;

export class ReadOnlyIndex {
  readonly path: string;
  readonly openedViaSnapshot: boolean;
  readonly snapshotDir: string | null;
  #db: DatabaseSync;

  constructor(db: DatabaseSync, path: string, snapshotDir: string | null) {
    this.#db = db;
    this.path = path;
    this.snapshotDir = snapshotDir;
    this.openedViaSnapshot = snapshotDir !== null;
  }

  all<T>(sql: string, params: unknown[] = []): T[] {
    assertSelect(sql);
    return this.#db.prepare(sql).all(...params) as T[];
  }

  get<T>(sql: string, params: unknown[] = []): T | undefined {
    assertSelect(sql);
    return this.#db.prepare(sql).get(...params) as T | undefined;
  }

  close(): void {
    this.#db.close();
    if (this.snapshotDir) {
      rmSync(this.snapshotDir, { recursive: true, force: true });
    }
  }
}

export function openIndex(indexPath: string, home?: string): ReadOnlyIndex {
  const abs = resolve(indexPath);
  if (!existsSync(abs)) {
    throw new Error(`Envelope index not found: ${abs}`);
  }

  if (isInsideLiveMailStore(abs, home)) {
    const snapshot = snapshotLiveIndex(abs);
    try {
      return openReadOnlyFile(snapshot.file, snapshot.dir);
    } catch (error) {
      rmSync(snapshot.dir, { recursive: true, force: true });
      throw error;
    }
  }

  return openReadOnlyFile(abs, null);
}

function openReadOnlyFile(filePath: string, snapshotDir: string | null): ReadOnlyIndex {
  if (isInsideLiveMailStore(filePath)) {
    throw new Error(
      `Refusing to let SQLite open the live Mail store at ${filePath}. Snapshot it first.`,
    );
  }

  // Snapshots include a cloned -wal; immutable=1 would ignore it.
  // Fixtures / explicit --index files stay immutable so SQLite never
  // creates a sidecar next to a file we don't own.
  const uri = readOnlyUri(filePath, { immutable: snapshotDir === null });
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    db.enableDefensive(true);
    db.setAuthorizer((actionCode: number) =>
      READ_ACTIONS.has(actionCode) ? constants.SQLITE_OK : constants.SQLITE_DENY,
    );
  } catch (error) {
    db.close();
    throw error;
  }
  return new ReadOnlyIndex(db, filePath, snapshotDir);
}

export function readOnlyUri(filePath: string, opts: { immutable?: boolean } = {}): string {
  const uri = pathToFileURL(resolve(filePath));
  uri.searchParams.set("mode", "ro");
  if (opts.immutable !== false) {
    uri.searchParams.set("immutable", "1");
  }
  return uri.href;
}

function snapshotLiveIndex(liveIndexPath: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "applemailmcp-"));
  const file = join(dir, basename(liveIndexPath));
  cloneFile(liveIndexPath, file);
  const wal = liveIndexPath + "-wal";
  if (existsSync(wal)) {
    cloneFile(wal, file + "-wal");
  }
  return { dir, file };
}

function cloneFile(src: string, dest: string): void {
  if (process.platform === "darwin") {
    const cloned = spawnSync("cp", ["-c", src, dest], { encoding: "utf8" });
    if (cloned.status === 0) {
      return;
    }
  }
  copyFileSync(src, dest);
}

function assertSelect(sql: string): void {
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim();
  if (!/^SELECT\b/i.test(stripped)) {
    throw new Error("only SELECT statements are allowed against the envelope index");
  }
}
