//
//  dispatch.ts
//  AppleMailMCP
//
//  Tool calls against the exposed list: read tools, plus the mail server's
//  write tools while a remote Mail toggle grants them. Results are redacted
//  before they are returned. Mail and Messages link toggles can keep URLs in
//  the message tools; every other call strips credential links as before.
//  The audit line records keys, sizes and redaction counts — never argument
//  values, result text, or the URLs themselves.
//

import type { AuditFn } from "./audit.ts";
import { includeDeletedRequested, omitDeletedMail, stripIncludeDeleted } from "./deleted.ts";
import { applyLinkExposure, cleanMessageIds } from "./link-expose.ts";
import { redact, redactToolResult } from "./redact.ts";

export type ExposedTool = {
  key: string;
  label: string;
  name: string;
  description?: string;
  inputSchema: unknown;
  /** Set for a mail write tool: the remote toggle it needs, and the backend's own annotations. */
  grant?: "write" | "compose";
  annotations?: Record<string, unknown>;
};

export type ToolClient = {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
};

export function qualify(key: string, tool: string): string {
  return `${key}.${tool}`;
}

export function listQualified(exposed: readonly ExposedTool[]): Array<{
  name: string;
  description: string;
  inputSchema: unknown;
  annotations: Record<string, unknown>;
}> {
  return exposed.map((tool) => ({
    name: qualify(tool.key, tool.name),
    description: `[${tool.label}] ${tool.description ?? ""}`.trim(),
    inputSchema: tool.inputSchema,
    // A write tool keeps the backend's own hints, with readOnlyHint forced off.
    annotations: tool.grant ? { ...tool.annotations, readOnlyHint: false } : { readOnlyHint: true },
  }));
}

/** Drop mail write tools whose remote toggle is off now, whatever the backend was started with. */
export function grantedTools(
  exposed: readonly ExposedTool[],
  grants: { write: boolean; compose: boolean },
): ExposedTool[] {
  return exposed.filter((tool) => !tool.grant || grants[tool.grant]);
}

function idsFromArgs(tool: string, args: Record<string, unknown>): string[] {
  const keys = ["messageId", "message_id", "guid", "chatId", "chat_id"];
  if (tool === "get_message" || tool === "get_thread" || tool === "get_conversation" || tool === "get_links") {
    keys.push("id");
  }
  const found: string[] = [];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) found.push(String(value));
  }
  return found;
}

function splitName(full: string): { key: string; tool: string } {
  const split = full.indexOf(".");
  if (split === -1) return { key: "", tool: full };
  return { key: full.slice(0, split), tool: full.slice(split + 1) };
}

function unknown(full: string): { isError: true; content: Array<{ type: "text"; text: string }> } {
  return { isError: true, content: [{ type: "text", text: `Unknown tool: ${full}` }] };
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error("tool timed out");
      err.name = "TimeoutError";
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The message ids a mail write names: `id` for most tools, `ids` (up to 50) for move_to_trash. */
function writeTargets(args: Record<string, unknown> | undefined): Record<string, unknown> {
  const isId = (value: unknown): value is string | number =>
    (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.length > 0);
  const out: Record<string, unknown> = {};
  if (isId(args?.id)) out.targetId = String(args.id).slice(0, 64);
  if (Array.isArray(args?.ids)) {
    const ids = args.ids.filter(isId).map((value) => String(value).slice(0, 64));
    out.targetIds = ids;
    out.count = ids.length;
  }
  return out;
}

export type DispatchOptions = {
  /** When omitted, deleted mail is hidden. Pass false to include it. */
  hideDeleted?: boolean;
  /**
   * Set only for a message tool while that source's links toggle is on.
   * Omitted means today's link stripping.
   */
  links?: { enabled: boolean; allow: readonly string[] };
};

const DELETED_FILTER_TOOLS = new Set(["search_mail", "get_thread"]);

export async function dispatchCall(
  exposed: readonly ExposedTool[],
  clients: ReadonlyMap<string, ToolClient>,
  fullName: string,
  args: Record<string, unknown> | undefined,
  audit: AuditFn,
  timeoutMs: number,
  options: DispatchOptions = {},
): Promise<unknown> {
  const { key, tool } = splitName(fullName);
  const match = exposed.find((item) => item.key === key && item.name === tool);
  if (!match) {
    audit({ event: "call_rejected", tool: fullName, reason: "not_exposed" });
    return unknown(fullName);
  }
  const client = clients.get(key);
  if (!client) {
    audit({ event: "call_rejected", backend: match.label, tool, reason: "backend_down" });
    return unknown(fullName);
  }

  const started = Date.now();
  audit({
    event: "call",
    backend: match.label,
    tool,
    argKeys: Object.keys(args ?? {}),
    // A mail write names the messages it touched, as Calendar and Reminders writes do. Never the other arguments.
    ...(match.grant ? writeTargets(args) : {}),
  });

  const rawArgs = args ?? {};
  const showDeleted = includeDeletedRequested(rawArgs);
  const forwarded = stripIncludeDeleted(rawArgs);
  const hideDeleted = options.hideDeleted !== false && !showDeleted;

  try {
    const result = await withTimeout(client.callTool(tool, forwarded), timeoutMs);
    const visible =
      key === "mail" && DELETED_FILTER_TOOLS.has(tool) && hideDeleted ? omitDeletedMail(result) : result;
    if (options.links?.enabled) {
      const exposed = applyLinkExposure(visible, options.links.allow);
      const messageIds = cleanMessageIds([...idsFromArgs(tool, rawArgs), ...exposed.messageIds]);
      audit({
        event: "call_done",
        backend: match.label,
        tool,
        ms: Date.now() - started,
        bytes: JSON.stringify(exposed.result).length,
        redacted: exposed.counts,
        ...(exposed.links.length > 0 ? { linksExposed: exposed.links.length, messageIds } : {}),
      });
      return exposed.result;
    }
    const filtered = redactToolResult(visible);
    audit({
      event: "call_done",
      backend: match.label,
      tool,
      ms: Date.now() - started,
      bytes: JSON.stringify(filtered.result).length,
      redacted: filtered.counts,
    });
    return filtered.result;
  } catch (err) {
    audit({
      event: "call_failed",
      backend: match.label,
      tool,
      ms: Date.now() - started,
      errorType: err instanceof Error ? err.name : "Error",
    });
    const message = err instanceof Error ? err.message : "tool failed";
    const filtered = redact(message).text.slice(0, 300);
    return {
      isError: true,
      content: [{ type: "text", text: `Tool failed: ${filtered}` }],
    };
  }
}
