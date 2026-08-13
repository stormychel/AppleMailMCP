//
//  store.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MailStore } from "./types.ts";

const VERSION_DIR = /^V\d+$/;

export function mailRootForHome(home: string = homedir()): string {
  return join(home, "Library", "Mail");
}

export function isInsideLiveMailStore(path: string, home: string = homedir()): boolean {
  const live = resolve(mailRootForHome(home));
  const abs = resolve(path);
  return abs === live || abs.startsWith(live + "/");
}

export function findMailStore(home: string = homedir()): MailStore {
  const mailRoot = mailRootForHome(home);
  if (!existsSync(mailRoot)) {
    throw new Error(`Mail store not found at ${mailRoot}`);
  }

  const versions = readdirSync(mailRoot)
    .filter((name) => VERSION_DIR.test(name))
    .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));

  if (versions.length === 0) {
    const listing = readdirSync(mailRoot).join(", ") || "(empty)";
    throw new Error(
      `No V* Mail version directory under ${mailRoot}. Detected: ${listing}. Refusing to guess.`,
    );
  }

  const version = versions[0];
  const versionDir = join(mailRoot, version);
  const indexPath = join(versionDir, "MailData", "Envelope Index");
  if (!existsSync(indexPath)) {
    throw new Error(
      `Envelope index missing at ${indexPath} (detected store version ${version}).`,
    );
  }

  return { mailRoot, version, versionDir, indexPath };
}

export function parseMailboxUrl(url: string): { scheme: string; accountId: string; path: string } {
  const match = url.match(/^([a-z][a-z0-9+.-]*):\/\/([^/]+)\/?(.*)$/i);
  if (!match) {
    return { scheme: "unknown", accountId: url, path: "" };
  }
  return {
    scheme: match[1].toLowerCase(),
    accountId: decodeURIComponent(match[2]),
    path: decodeURIComponent(match[3]),
  };
}
