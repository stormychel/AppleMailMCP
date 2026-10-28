//
//  settings.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//
//  Remote settings live under the "remote" key of the shared config file
//  (~/.config/applemail/config.json), beside the local "switches" (#110). The
//  two never mix: the remote server reads only "remote", and the backends it
//  spawns read no config file at all, so a local switch cannot widen what
//  the remote endpoint exposes. Each section is handed to its parser as JSON
//  text, so a missing or malformed section falls back exactly as a missing
//  or malformed state file did in GrokBotMCP.
//

import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { configPath } from "../config.ts";

export const REMOTE_KEY = "remote";

export type RemoteSection = "sources" | "options" | "links" | "writes";

export type RemoteSettings = {
  path: string | null;
  /**
   * The file exists but is not a readable JSON object. Read sources then fail
   * closed (all off), as writes and links already do, rather than falling back
   * to defaults that could turn a source back on.
   */
  malformed: boolean;
  /** 0 when there is no file; reconcile compares it to spot a change. */
  mtimeMs: number;
  /** The section as JSON text, or null when it is absent. */
  section(name: RemoteSection): string | null;
};

function readRoot(path: string | null): Record<string, unknown> | null {
  if (!path) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function mtimeOf(path: string | null): number {
  if (!path) return 0;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

export function sectionText(root: Record<string, unknown> | null, name: RemoteSection): string | null {
  const remote = root?.[REMOTE_KEY];
  if (!remote || typeof remote !== "object" || Array.isArray(remote)) return null;
  const record = remote as Record<string, unknown>;
  if (!Object.hasOwn(record, name)) return null;
  return JSON.stringify(record[name]);
}

export function readRemoteSettings(env: NodeJS.ProcessEnv = process.env): RemoteSettings {
  const path = configPath(env);
  const mtimeMs = mtimeOf(path);
  const root = readRoot(path);
  // mtime 0 means no file, which is a fresh install and gets the defaults.
  const malformed = root === null && mtimeMs !== 0;
  return { path, mtimeMs, malformed, section: (name) => sectionText(root, name) };
}

/**
 * Update one remote section in place, keeping every other key of the file
 * (the local switches included). A malformed section starts from `fallback`
 * rather than being rewritten into something wider. Refuses when the file
 * exists but is not a JSON object, so a typo is never overwritten.
 */
export function patchRemoteSection(
  name: RemoteSection,
  fallback: Record<string, unknown>,
  mutate: (raw: Record<string, unknown>) => void,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const path = configPath(env);
  if (!path) throw new Error("no config file: HOME is unset or APPLEMAIL_CONFIG is empty");
  let root: Record<string, unknown> = {};
  let text: string | null = null;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text !== null && text.trim()) {
    const parsed = readRoot(path);
    if (!parsed) throw new Error(`${path} is not a JSON object. Fix it before changing remote settings.`);
    root = parsed;
  }
  const remote =
    root[REMOTE_KEY] && typeof root[REMOTE_KEY] === "object" && !Array.isArray(root[REMOTE_KEY])
      ? (root[REMOTE_KEY] as Record<string, unknown>)
      : {};
  const current = remote[name];
  const raw =
    current && typeof current === "object" && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : { ...fallback };
  mutate(raw);
  root[REMOTE_KEY] = { ...remote, [name]: raw };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(root, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return raw;
}
