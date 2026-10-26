//
//  options.ts
//  AppleMailMCP
//
//  Gateway options the menu bar can flip without a restart. The "options"
//  section of the remote settings wins when it carries a boolean. Otherwise APPLEMAIL_REMOTE_HIDE_DELETED, and
//  otherwise deleted mail stays hidden.
//

import type { RemoteSettings } from "./settings.ts";

export type GatewayOptions = {
  hideDeleted: boolean;
};

function envFlag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const value = env[name];
  if (value === undefined || value === "") return fallback;
  return value === "1" || value === "true";
}

export function optionsFromEnv(env: NodeJS.ProcessEnv): GatewayOptions {
  return { hideDeleted: envFlag(env, "APPLEMAIL_REMOTE_HIDE_DELETED", true) };
}

export function parseOptions(text: string | null, env: NodeJS.ProcessEnv = {}): GatewayOptions {
  const fallback = optionsFromEnv(env);
  if (text === null || !text.trim()) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fallback;
  }
  if (!parsed || typeof parsed !== "object") return fallback;
  const record = parsed as Record<string, unknown>;
  if (typeof record.hideDeleted !== "boolean") return fallback;
  return { hideDeleted: record.hideDeleted };
}

export function readOptions(settings: RemoteSettings, env: NodeJS.ProcessEnv = process.env): GatewayOptions {
  return parseOptions(settings.section("options"), env);
}
