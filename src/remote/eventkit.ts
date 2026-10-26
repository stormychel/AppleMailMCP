//
//  eventkit.ts
//  AppleMailMCP
//
//  The gateway does not link EventKit. It speaks JSON to helpers/eventkit-bridge,
//  a small Swift helper, over stdin and stdout. Tests use EventKitClient
//  directly and never spawn the helper.
//

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { scrubEnv } from "./policy.ts";

export type BridgeOp =
  | "create_event"
  | "update_event"
  | "delete_event"
  | "create_reminder"
  | "update_reminder"
  | "delete_reminder"
  | "defaults";

export type BridgeRequest = {
  op: BridgeOp;
  allow: string[];
  title?: string;
  start?: string;
  end?: string;
  timeZone?: string;
  allDay?: boolean;
  calendar?: string;
  location?: string;
  notes?: string;
  alarms?: number[];
  id?: string;
  span?: "this" | "future";
  occurrence?: string;
  list?: string;
  due?: string;
  dueDateOnly?: boolean;
  clearDue?: boolean;
  priority?: number;
  completed?: boolean;
  /** Other ids and, for an iCloud list, the list name from the read database. */
  aliases?: string[];
  entity?: "event" | "reminder";
};

export type TargetChoice = {
  title: string;
  id: string;
  source?: string;
};

export type EventKitErrorCode =
  | "tcc_denied"
  | "not_found"
  | "not_allowlisted"
  | "read_only"
  | "invalid"
  | "helper_missing"
  | "failed";

export type EventKitResult =
  | {
      ok: true;
      id: string;
      summary: string;
      calendar?: string;
      list?: string;
      completed?: boolean;
      source?: string;
    }
  | {
      ok: false;
      error: EventKitErrorCode;
      message: string;
      miss?: "none" | "ambiguous";
      choices?: TargetChoice[];
    };

export type EventKitClient = {
  call(request: BridgeRequest): Promise<EventKitResult>;
};

/** Where helpers/eventkit-bridge/build.sh puts the helper, unless APPLEMAIL_REMOTE_EVENTKIT_BIN says otherwise. */
export function eventKitBin(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.APPLEMAIL_REMOTE_EVENTKIT_BIN;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return fileURLToPath(new URL("../../helpers/eventkit-bridge/build/applemail-eventkit", import.meta.url));
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function parseBridgeOutput(stdout: string): EventKitResult {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  let parsed: unknown;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      parsed = JSON.parse(lines[i] ?? "");
      break;
    } catch {
      parsed = undefined;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "failed", message: "EventKit helper returned nothing readable." };
  }
  const record = parsed as Record<string, unknown>;
  if (record.ok === true) {
    const id = asString(record.id);
    const summary = asString(record.summary) ?? "(untitled)";
    if (!id) return { ok: false, error: "failed", message: "EventKit helper did not return an id." };
    const result: EventKitResult = { ok: true, id, summary };
    if (result.ok) {
      const calendar = asString(record.calendar);
      const list = asString(record.list);
      const source = asString(record.source);
      if (calendar) result.calendar = calendar;
      if (list) result.list = list;
      if (source) result.source = source;
      if (typeof record.completed === "boolean") result.completed = record.completed;
    }
    return result;
  }
  const code = record.error;
  const known: EventKitErrorCode[] = [
    "tcc_denied",
    "not_found",
    "not_allowlisted",
    "read_only",
    "invalid",
    "helper_missing",
    "failed",
  ];
  const error = typeof code === "string" && known.includes(code as EventKitErrorCode) ? (code as EventKitErrorCode) : "failed";
  const message =
    typeof record.message === "string" && record.message.trim()
      ? record.message.trim().slice(0, 1500)
      : "EventKit helper failed.";
  const miss = record.miss === "none" || record.miss === "ambiguous" ? record.miss : undefined;
  const choices = parseChoices(record.choices);
  return { ok: false, error, message, miss, choices };
}

function parseChoices(value: unknown): TargetChoice[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const choices: TargetChoice[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const title = asString(record.title);
    const id = asString(record.id);
    if (!title || !id) continue;
    const source = asString(record.source);
    choices.push(source ? { title, id, source } : { title, id });
  }
  return choices.length > 0 ? choices : undefined;
}

function helperMissing(bin: string): EventKitResult {
  return {
    ok: false,
    error: "helper_missing",
    message: `The EventKit helper is not built (${bin}). Run helpers/eventkit-bridge/build.sh, then restart the remote server.`,
  };
}

export function createEventKitClient(
  bin: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): EventKitClient {
  return {
    call(request) {
      return runEventKit(bin, request, timeoutMs, env);
    },
  };
}

function runEventKit(
  bin: string,
  request: BridgeRequest,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<EventKitResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: EventKitResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(bin, [], {
        env: scrubEnv(env),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
      finish(code === "ENOENT" ? helperMissing(bin) : { ok: false, error: "failed", message: "Could not start the EventKit helper." });
      return;
    }

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, error: "failed", message: "EventKit helper timed out." });
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 1_000_000) {
        child.kill("SIGKILL");
        finish({ ok: false, error: "failed", message: "EventKit helper returned too much output." });
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 8_000) stderr = stderr.slice(-4_000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
      finish(code === "ENOENT" ? helperMissing(bin) : { ok: false, error: "failed", message: "Could not start the EventKit helper." });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      const parsed = parseBridgeOutput(stdout);
      if (!stdout.trim() && code) {
        const hint = stderr.trim().slice(0, 180);
        finish({
          ok: false,
          error: "failed",
          message: hint ? `EventKit helper exited ${code}: ${hint}` : `EventKit helper exited ${code}.`,
        });
        return;
      }
      finish(parsed);
    });

    try {
      child.stdin.end(JSON.stringify(request));
    } catch {
      clearTimeout(timer);
      child.kill("SIGKILL");
      finish({ ok: false, error: "failed", message: "Could not talk to the EventKit helper." });
    }
  });
}
