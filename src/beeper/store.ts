//
//  store.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 17/12/2026.
//

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { canonicalPath, isInsideCanonical, sharesInodeWith, sqliteFamily } from "../store.ts";

/** Points the server at another index.db, e.g. a second Beeper profile. */
export const BEEPER_DB_ENV = "APPLEBEEPER_DB";

const DB_NAME = "index.db";
/** Beeper's Matrix crypto keys live here. Nothing in this repo ever opens it. */
const ACCOUNT_DB = "account.db";

export type BeeperStore = { root: string; dbPath: string };

/**
 * Beeper Desktop keeps its local message index in its Application Support
 * folder. The whole folder is treated as live: Beeper writes index.db through
 * a WAL, and account.db beside it holds the account's crypto keys.
 */
export function beeperRootForHome(home: string = homedir()): string {
  return join(home, "Library", "Application Support", "BeeperTexts");
}

export function isInsideLiveBeeperStore(path: string, home: string = homedir()): boolean {
  const root = beeperRootForHome(home);
  if (isInsideCanonical(path, root)) {
    return true;
  }
  const abs = canonicalPath(path);
  return sharesInodeWith(abs, () => [...sqliteFamily(join(root, DB_NAME)), ...sqliteFamily(join(root, ACCOUNT_DB))]);
}

/**
 * account.db, any of its sidecars, or a hardlink to one. Refused before
 * anything is copied, so the keys are never even snapshotted.
 */
export function isBeeperAccountDb(path: string, home: string = homedir()): boolean {
  const abs = canonicalPath(path);
  if (/^account\.db(-wal|-shm|-journal)?$/i.test(basename(abs))) {
    return true;
  }
  return sharesInodeWith(abs, () => sqliteFamily(join(beeperRootForHome(home), ACCOUNT_DB)));
}

export function findBeeperStore(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): BeeperStore {
  const override = env[BEEPER_DB_ENV];
  if (override) {
    const dbPath = resolve(override);
    if (!existsSync(dbPath)) {
      throw new Error(`Beeper database not found: ${dbPath} (from ${BEEPER_DB_ENV}).`);
    }
    return { root: resolve(dbPath, ".."), dbPath };
  }
  const root = beeperRootForHome(home);
  if (!existsSync(root)) {
    throw new Error(`Beeper store not found at ${root}. Beeper Desktop has to have been signed in on this Mac.`);
  }
  const dbPath = join(root, DB_NAME);
  if (!existsSync(dbPath)) {
    throw new Error(`${DB_NAME} missing at ${dbPath}.`);
  }
  return { root, dbPath };
}
