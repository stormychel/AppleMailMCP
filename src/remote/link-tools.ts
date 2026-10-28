//
//  link-tools.ts
//  AppleMailMCP
//
//  mail.get_links is a gateway tool. It is registered only while Mail links
//  is on. It reads one message through the existing mail backend and returns
//  the URLs. It does not open them, and it does not send the rest of the body.
//

import type { AuditFn } from "./audit.ts";
import type { ExposedTool, ToolClient } from "./dispatch.ts";
import { applyLinkExposure, cleanMessageIds } from "./link-expose.ts";
import { linksActive, type LinksConfig } from "./links.ts";
import { redact, redactToolResult } from "./redact.ts";

const TOOL_NAME = "mail.get_links";

export function isGatewayLinkTool(name: string): boolean {
  return name === TOOL_NAME;
}

export function listLinkTools(config: LinksConfig): Array<{
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
  };
  annotations: { readOnlyHint: true };
}> {
  if (!linksActive(config, "mail")) return [];
  return [
    {
      name: TOOL_NAME,
      description:
        "[Mail] http(s) URLs and anchor text from one message, including HTML hrefs. Does not open or fetch any URL. Registered only while Mail links is on.",
      inputSchema: {
        type: "object",
        properties: {
          messageId: {
            description: "Id from mail.search_mail or mail.get_message. A whole number, or those digits as text.",
            anyOf: [{ type: "integer" }, { type: "string" }],
          },
        },
        required: ["messageId"],
      },
      annotations: { readOnlyHint: true },
    },
  ];
}

export type GetLinksInput = {
  args: Record<string, unknown> | undefined;
  links: LinksConfig;
  exposed: readonly ExposedTool[];
  clients: ReadonlyMap<string, ToolClient>;
  audit: AuditFn;
  timeoutMs: number;
};

export async function dispatchGetLinks(input: GetLinksInput): Promise<unknown> {
  if (!linksActive(input.links, "mail")) {
    input.audit({ event: "call_rejected", tool: TOOL_NAME, reason: "links_off" });
    return toolError("Mail links are off.");
  }
  const messageId = readMessageId(input.args);
  if (!messageId) return toolError("Pass messageId.");
  const tool = input.exposed.find((item) => item.key === "mail" && item.name === "get_message");
  const client = input.clients.get("mail");
  if (!tool || !client) return toolError("Mail is not available.");
  const forwarded = argsForMessage(tool.inputSchema, messageId);
  if ("error" in forwarded) return toolError(forwarded.error);

  const started = Date.now();
  input.audit({
    event: "call",
    backend: "Mail",
    tool: "get_links",
    argKeys: Object.keys(input.args ?? {}),
  });
  try {
    const result = await withTimeout(client.callTool("get_message", forwarded.args), input.timeoutMs);
    if (isToolError(result)) {
      const filtered = redactToolResult(result);
      input.audit({
        event: "call_done",
        backend: "Mail",
        tool: "get_links",
        ms: Date.now() - started,
        bytes: JSON.stringify(filtered.result).length,
        redacted: filtered.counts,
      });
      return filtered.result;
    }
    const exposed = applyLinkExposure(result, input.links.mailAllow);
    const links = exposed.links;
    const body = {
      content: [{ type: "text" as const, text: links.length === 0 ? "No links." : formatLinks(links) }],
      structuredContent: { messageId: messageId.text, links },
    };
    input.audit({
      event: "call_done",
      backend: "Mail",
      tool: "get_links",
      ms: Date.now() - started,
      bytes: JSON.stringify(body).length,
      redacted: exposed.counts,
      ...(links.length > 0
        ? { linksExposed: links.length, messageIds: cleanMessageIds([messageId.text, ...exposed.messageIds]) }
        : {}),
    });
    return body;
  } catch (err) {
    input.audit({
      event: "call_failed",
      backend: "Mail",
      tool: "get_links",
      ms: Date.now() - started,
      errorType: err instanceof Error ? err.name : "Error",
    });
    const message = err instanceof Error ? err.message : "tool failed";
    return toolError(`Tool failed: ${redact(message).text.slice(0, 300)}`);
  }
}

function formatLinks(links: ReadonlyArray<{ url: string; text?: string }>): string {
  return links.map((link) => (link.text ? `${link.text}: ${link.url}` : link.url)).join("\n");
}

type ParsedId = { text: string; numeric: number | null };

function readMessageId(args: Record<string, unknown> | undefined): ParsedId | null {
  if (!args) return null;
  for (const key of ["messageId", "id", "message_id"]) {
    if (!(key in args)) continue;
    const parsed = parseIdValue(args[key]);
    if (parsed) return parsed;
  }
  return null;
}

function parseIdValue(value: unknown): ParsedId | null {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return null;
    return { text: String(value), numeric: value };
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  if (/^-?\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isSafeInteger(numeric)) return { text: trimmed, numeric };
  }
  return { text: trimmed, numeric: null };
}

function argsForMessage(schema: unknown, id: ParsedId): { args: Record<string, unknown> } | { error: string } {
  const record = schema && typeof schema === "object" && !Array.isArray(schema) ? (schema as { properties?: unknown }) : {};
  const properties =
    record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)
      ? (record.properties as Record<string, unknown>)
      : {};
  const keys = Object.keys(properties);
  const candidates = ["messageId", "message_id", "id", "guid"].filter((key) => keys.includes(key));
  const integerKey = candidates.find((key) => expectsInteger(properties[key]));
  const key = integerKey ?? candidates[0];
  if (!key) {
    if (keys.length === 0) return { args: { messageId: id.text, id: id.numeric ?? id.text } };
    return { args: { messageId: id.text } };
  }
  if (expectsInteger(properties[key])) {
    if (id.numeric === null) return { error: "messageId must be an integer." };
    return { args: { [key]: id.numeric } };
  }
  return { args: { [key]: id.text } };
}

function expectsInteger(prop: unknown): boolean {
  if (!prop || typeof prop !== "object") return false;
  const type = (prop as { type?: unknown }).type;
  const types = typeof type === "string" ? [type] : Array.isArray(type) ? type : [];
  return types.some((item) => item === "integer" || item === "number");
}

function isToolError(result: unknown): boolean {
  return Boolean(result && typeof result === "object" && (result as { isError?: unknown }).isError === true);
}

function toolError(text: string): { isError: true; content: Array<{ type: "text"; text: string }> } {
  return { isError: true, content: [{ type: "text", text: redact(text).text.slice(0, 500) }] };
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
