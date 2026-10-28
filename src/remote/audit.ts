//
//  audit.ts
//  AppleMailMCP
//
//  Append-only audit log. Unknown keys are dropped on the way in, string
//  values are length-capped, and a few keys are refused outright so a bug
//  cannot write a token, a path, a prompt or a message body.
//

import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

const SAFE_KEYS = new Set([
  "ts",
  "event",
  "backend",
  "tool",
  "reason",
  "ms",
  "bytes",
  "redacted",
  "errorType",
  "readOnly",
  "tools",
  "withheld",
  "host",
  "port",
  "tokenRequired",
  "enabled",
  "key",
  "label",
  "argKeys",
  "pid",
  "backends",
  "rateLimitRpm",
  "rateLimitBurst",
  "maxConcurrent",
  "mode",
  "count",
  "targetId",
  "targetIds",
  "summary",
  "span",
  "messageIds",
  "linksExposed",
]);

const REFUSED_KEYS = new Set([
  "token",
  "secret",
  "authorization",
  "password",
  "prompt",
  "text",
  "arguments",
  "args",
  "body",
  "url",
  "path",
  "header",
  "result",
  "error",
  "message",
]);

const MAX_STRING = 80;
// Room for the 50 ids a move_to_trash call may name (MAX_TRASH_IDS in src/mail-write.ts).
const MAX_ARRAY = 50;
const ROTATE_BYTES = 5_000_000;

export function sanitizeAudit(event: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event)) {
    if (REFUSED_KEYS.has(key) || !SAFE_KEYS.has(key)) continue;
    if (key === "redacted") {
      const counts = sanitizeCounts(value);
      if (counts) safe[key] = counts;
      continue;
    }
    const cleaned = sanitizeValue(key, value);
    if (cleaned !== undefined) safe[key] = cleaned;
  }
  return safe;
}

function sanitizeCounts(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: Record<string, number> = {};
  for (const name of ["otp", "link", "iban", "card"] as const) {
    const n = (value as Record<string, unknown>)[name];
    if (typeof n === "number" && Number.isFinite(n)) out[name] = n;
  }
  return out;
}

function sanitizeValue(key: string, value: unknown): unknown {
  if (typeof value === "string") {
    if (key === "host" && value !== "127.0.0.1") return undefined;
    if (value.length > MAX_STRING) return value.slice(0, MAX_STRING);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return value;
  }
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY).map((item) => {
      if (typeof item === "string") return item.slice(0, MAX_STRING);
      if (typeof item === "number" && Number.isFinite(item)) return item;
      if (item && typeof item === "object") return sanitizeAudit(item as Record<string, unknown>);
      return undefined;
    });
  }
  if (value && typeof value === "object") {
    return sanitizeAudit(value as Record<string, unknown>);
  }
  return undefined;
}

export type AuditFn = (event: Record<string, unknown>) => void;

export function createAudit(logPath: string): AuditFn {
  return (event) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...sanitizeAudit(event) });
    try {
      mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
      chmodSync(dirname(logPath), 0o700);
      try {
        if (statSync(logPath).size > ROTATE_BYTES) {
          renameOversize(logPath);
        }
      } catch {
        // first write creates the file
      }
      appendFileSync(logPath, `${line}\n`, { mode: 0o600 });
      chmodSync(logPath, 0o600);
    } catch (err) {
      const name = err instanceof Error ? err.name : "Error";
      console.error(`[remote] audit write failed: ${name}`);
    }
    console.log(line);
  };
}

function renameOversize(logPath: string): void {
  try {
    renameSync(logPath, `${logPath}.1`);
  } catch {
    // another writer rotated it
  }
}

export function parseAuditLine(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return sanitizeAudit(parsed as Record<string, unknown>);
  } catch {
    return null;
  }
}
