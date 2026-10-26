//
//  desired.ts
//  AppleMailMCP
//
//  Which backends are switched on. The "sources" section of the remote
//  settings is authoritative when present, so the menu bar app can toggle one
//  backend without a reinstall.
//  Defaults: Mail, Calendar, Reminders and Notes on; Messages off.
//

import { BACKENDS, type BackendKey } from "./policy.ts";
import type { RemoteSettings } from "./settings.ts";

export type Desired = Record<BackendKey, boolean>;

export const DEFAULT_DESIRED: Desired = {
  mail: true,
  cal: true,
  reminders: true,
  msg: false,
  notes: true,
};

const ALIASES: Record<string, BackendKey> = {
  mail: "mail",
  cal: "cal",
  calendar: "cal",
  reminders: "reminders",
  reminder: "reminders",
  msg: "msg",
  messages: "msg",
  message: "msg",
  notes: "notes",
  note: "notes",
};

export function canonicalBackend(name: string): BackendKey | null {
  return ALIASES[name.trim().toLowerCase()] ?? null;
}

function envFlag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  return value === "1";
}

export function desiredFromEnv(env: NodeJS.ProcessEnv): Desired {
  return {
    mail: envFlag(env, "APPLEMAIL_REMOTE_ENABLE_MAIL", DEFAULT_DESIRED.mail),
    cal: envFlag(env, "APPLEMAIL_REMOTE_ENABLE_CAL", DEFAULT_DESIRED.cal),
    reminders: envFlag(env, "APPLEMAIL_REMOTE_ENABLE_REMINDERS", DEFAULT_DESIRED.reminders),
    msg: envFlag(env, "APPLEMAIL_REMOTE_ENABLE_MSG", DEFAULT_DESIRED.msg),
    notes: envFlag(env, "APPLEMAIL_REMOTE_ENABLE_NOTES", DEFAULT_DESIRED.notes),
  };
}

export function parseDesired(text: string | null, env: NodeJS.ProcessEnv = {}): Desired {
  if (text === null || !text.trim()) return desiredFromEnv(env);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return desiredFromEnv(env);
  }
  if (!parsed || typeof parsed !== "object") return desiredFromEnv(env);
  const record = parsed as Record<string, unknown>;
  const base = desiredFromEnv(env);
  const out: Desired = { ...base };
  for (const spec of BACKENDS) {
    if (typeof record[spec.key] === "boolean") out[spec.key] = record[spec.key] as boolean;
  }
  return out;
}

export const NO_SOURCES: Desired = { mail: false, cal: false, reminders: false, msg: false, notes: false };

export function readDesired(settings: RemoteSettings, env: NodeJS.ProcessEnv = process.env): Desired {
  if (settings.malformed) return { ...NO_SOURCES };
  return parseDesired(settings.section("sources"), env);
}

export function setBackend(current: Desired, name: string, enabled: boolean): Desired {
  const key = canonicalBackend(name);
  if (!key) {
    throw new Error(`unknown backend "${name}" (expected mail, cal, reminders, msg, notes)`);
  }
  return { ...current, [key]: enabled };
}
