//
//  runtime-status.ts
//  AppleMailMCP
//
//  Status file the menu bar reads. It describes which backends are actually
//  exposed. It never contains the token, the secret path, or a URL.
//

import type { BackendKey } from "./policy.ts";

export type RuntimeBackend = {
  key: BackendKey;
  label: string;
  enabled: boolean;
  up: boolean;
  tools: string[];
  withheld: string[];
  /** "read", or for mail the remote write flags it was started with ("write", "compose", "write+compose"). */
  mode: string | null;
  errorType: string | null;
};

export type RuntimeStatus = {
  pid: number;
  startedAt: string;
  port: number;
  mode: "raw";
  tokenRequired: true;
  rateLimitRpm: number;
  rateLimitBurst: number;
  maxConcurrent: number;
  backends: RuntimeBackend[];
};

const FORBIDDEN_KEYS = new Set([
  "token",
  "secret",
  "authorization",
  "publicUrl",
  "url",
  "path",
  "APPLEMAIL_REMOTE_TOKEN",
  "APPLEMAIL_REMOTE_SECRET_PATH",
]);

export function assertNoSecrets(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) assertNoSecrets(item);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`runtime status must not contain ${key}`);
    }
    assertNoSecrets(item);
  }
}
