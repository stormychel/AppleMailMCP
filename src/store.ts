//
//  store.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 13/08/2026.
//

import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MailStore } from "./types.ts";

const VERSION_DIR = /^V\d+$/;

export function mailRootForHome(home: string = homedir()): string {
  return join(home, "Library", "Mail");
}

export function isInsideLiveMailStore(path: string, home: string = homedir()): boolean {
  if (isInsideCanonical(path, mailRootForHome(home))) {
    return true;
  }
  const abs = canonicalPath(path);
  // realpath resolves symlinks but not hardlinks, and a hardlink to the live
  // Envelope Index is the same inode under a different name. Only reachable
  // via an explicit --index, but the invariant should not depend on that.
  return sharesInodeWithLiveIndex(abs, home);
}

function sharesInodeWithLiveIndex(absolutePath: string, home: string): boolean {
  // The version directory is discovered, never assumed — V10 today, V11 next.
  return sharesInodeWith(absolutePath, () => findMailStore(home).indexPath);
}

/**
 * Shared with the Calendar store guard: realpath resolves symlinks but not
 * hardlinks, and a hardlink to a live database is the same inode under a
 * different name.
 */
export function sharesInodeWith(absolutePath: string, liveFile: () => string): boolean {
  try {
    const candidate = statSync(absolutePath);
    if (candidate.nlink < 2) {
      return false;
    }
    const live = statSync(liveFile());
    return candidate.dev === live.dev && candidate.ino === live.ino;
  } catch {
    return false;
  }
}

/** True when `path` is `root` itself or lives under it, symlinks resolved. */
export function isInsideCanonical(path: string, root: string): boolean {
  const live = canonicalPath(root).toLowerCase();
  const abs = canonicalPath(path).toLowerCase();
  return abs === live || abs.startsWith(live + "/");
}

/**
 * realpath, not resolve: a symlink pointing at the live Envelope Index would
 * otherwise slip past the guard and let SQLite open the store Mail is writing.
 * Compared case-folded because APFS is case-insensitive by default — a false
 * positive only costs us a snapshot, a false negative costs the invariant.
 */
export function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    // The path need not exist yet; lexical resolution is the best we can do.
    return abs;
  }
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
    accountId: safeDecode(match[2]),
    path: safeDecode(match[3]),
  };
}

/**
 * One malformed percent sequence in one mailbox url must not take down the
 * whole listing. The raw value is still more useful than an exception.
 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
