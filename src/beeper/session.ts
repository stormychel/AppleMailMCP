//
//  session.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 17/12/2026.
//

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { openIndex, type ReadOnlyIndex } from "../db.ts";
import { assertKnownBeeperSchema, wrapBeeperError } from "./schema.ts";
import { findBeeperStore, isBeeperAccountDb, isInsideLiveBeeperStore } from "./store.ts";

export type BeeperSession = {
  index: ReadOnlyIndex;
  close: () => void;
};

export function openBeeperSession(
  options: { dbPath?: string; home?: string; env?: NodeJS.ProcessEnv } = {},
): BeeperSession {
  try {
    const dbPath = resolveDbPath(options);
    if (isBeeperAccountDb(dbPath, options.home)) {
      throw new Error(`Refusing to open ${dbPath}: account.db holds Beeper's crypto keys. Point at index.db.`);
    }
    const index = openIndex(dbPath, options.home, { isLive: isInsideLiveBeeperStore, label: "Beeper" });
    try {
      assertKnownBeeperSchema(index);
      return { index, close: () => index.close() };
    } catch (error) {
      index.close();
      throw error;
    }
  } catch (error) {
    throw wrapBeeperError(error, "failed to open Beeper session");
  }
}

function resolveDbPath(options: { dbPath?: string; home?: string; env?: NodeJS.ProcessEnv }): string {
  if (!options.dbPath) {
    return findBeeperStore(options.home, options.env).dbPath;
  }
  const abs = resolve(options.dbPath);
  if (!existsSync(abs)) {
    throw new Error(`Beeper database not found: ${abs}`);
  }
  return abs;
}
