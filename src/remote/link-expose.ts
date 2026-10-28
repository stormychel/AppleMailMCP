//
//  link-expose.ts
//  AppleMailMCP
//
//  Credential and opaque URLs are removed in src/redact.ts, before a tool
//  result reaches the bot. That is the stripping this feature turns off.
//  AppleMailMCP is a separate process; if it has already dropped an href,
//  the gateway cannot invent it. When the backend still sends HTML or a bare
//  URL, this module keeps the http(s) URL and copies it into a links array.
//
//  It never opens or fetches a URL. Codes, IBANs and card numbers still go
//  through redact().
//

import { emptyCounts, redact, type RedactionCounts } from "./redact.ts";
import { linkPermitted, parseAllowEntries } from "./links.ts";

export type PublicLink = {
  url: string;
  text?: string;
};

export type LinkExposureResult = {
  result: unknown;
  counts: RedactionCounts;
  links: PublicLink[];
  messageIds: string[];
};

type Found = {
  url: string;
  text?: string;
  raws: string[];
};

type Processed = {
  value: unknown;
  links: Found[];
  messageIds: string[];
  counts: RedactionCounts;
};

const MAX_LINKS = 50;
const MAX_FOUND = 100;
const MAX_DEPTH = 8;
const MAX_URL = 2048;

const BODY_KEYS = [
  "html",
  "htmlBody",
  "bodyHtml",
  "body_html",
  "htmlContent",
  "body",
  "plain",
  "plainText",
  "body_text",
  "snippet",
  "message",
  "text",
  "content",
];

const SENDER_KEYS = [
  "from",
  "sender",
  "fromAddress",
  "senderAddress",
  "from_address",
  "sender_address",
  "author",
  "handle",
  "email",
  "address",
];

const ID_KEYS = ["messageId", "message_id", "guid", "messageGuid", "message_guid", "id"];

export function applyLinkExposure(result: unknown, allow: readonly string[]): LinkExposureResult {
  const processed = processValue(result, [], allow, 0);
  let value = processed.value;
  const links = toPublic(processed.links);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    if (links.length > 0) {
      if (copy.structuredContent && typeof copy.structuredContent === "object" && !Array.isArray(copy.structuredContent)) {
        const structured: Record<string, unknown> = { ...(copy.structuredContent as Record<string, unknown>) };
        if (!Array.isArray(structured.links)) structured.links = links;
        copy.structuredContent = structured;
      } else if (copy.structuredContent === undefined) {
        copy.structuredContent = { links };
      }
      if (Array.isArray(copy.content)) {
        const missing = links.filter((link) => !JSON.stringify(copy.content).includes(link.url));
        if (missing.length > 0) {
          copy.content = [...copy.content, { type: "text", text: formatFooter(missing) }];
        }
      }
    }
    value = copy;
  }
  return {
    result: value,
    counts: processed.counts,
    links,
    messageIds: cleanMessageIds(processed.messageIds),
  };
}

export function cleanMessageIds(ids: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    if (out.length >= 20) break;
    const trimmed = id.trim();
    if (!trimmed || trimmed.length > 80) continue;
    if (/\s/.test(trimmed) || trimmed.includes("://") || /https?:/i.test(trimmed)) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function formatFooter(links: readonly PublicLink[]): string {
  return links.map((link) => (link.text ? `${link.text}: ${link.url}` : link.url)).join("\n");
}

function processValue(value: unknown, inherited: readonly string[], allow: readonly string[], depth: number): Processed {
  if (typeof value === "string") return processString(value, inherited, allow, depth);
  if (Array.isArray(value)) return processArray(value, inherited, allow, depth);
  if (value && typeof value === "object") return processObject(value as Record<string, unknown>, inherited, allow, depth);
  return { value, links: [], messageIds: [], counts: emptyCounts() };
}

function processArray(items: readonly unknown[], inherited: readonly string[], allow: readonly string[], depth: number): Processed {
  const next: unknown[] = [];
  const links: Found[] = [];
  const messageIds: string[] = [];
  const counts = emptyCounts();
  for (const item of items) {
    const processed = processValue(item, inherited, allow, depth + 1);
    next.push(processed.value);
    links.push(...processed.links);
    messageIds.push(...processed.messageIds);
    addCounts(counts, processed.counts);
  }
  return { value: next, links, messageIds, counts };
}

function processObject(
  record: Record<string, unknown>,
  inherited: readonly string[],
  allow: readonly string[],
  depth: number,
): Processed {
  if (isContentItem(record)) return processContentItem(record, inherited, allow, depth);
  if (isMessage(record)) return processMessage(record, inherited, allow, depth);
  return processGeneric(record, inherited, allow, depth);
}

function processGeneric(
  record: Record<string, unknown>,
  inherited: readonly string[],
  allow: readonly string[],
  depth: number,
): Processed {
  const copy: Record<string, unknown> = {};
  const links: Found[] = [];
  const messageIds: string[] = [];
  const counts = emptyCounts();
  for (const [key, item] of Object.entries(record)) {
    const processed = processValue(item, inherited, allow, depth + 1);
    copy[key] = processed.value;
    links.push(...processed.links);
    messageIds.push(...processed.messageIds);
    addCounts(counts, processed.counts);
  }
  if (
    links.length > 0 &&
    !Array.isArray(copy.links) &&
    !Array.isArray(record.content) &&
    !BODY_KEYS.some((key) => typeof record[key] === "string")
  ) {
    // A wrapper such as { messages: [...] } gets the aggregate. Message
    // objects already received their own array in processMessage. The MCP
    // envelope keeps its array on structuredContent instead.
    copy.links = toPublic(links);
  }
  return { value: copy, links, messageIds, counts };
}

function processContentItem(
  record: Record<string, unknown>,
  inherited: readonly string[],
  allow: readonly string[],
  depth: number,
): Processed {
  const copy: Record<string, unknown> = { ...record };
  const links: Found[] = [];
  const messageIds: string[] = [];
  const counts = emptyCounts();
  if (typeof copy.text === "string") {
    const processed = processString(copy.text, inherited, allow, depth + 1);
    copy.text = processed.value;
    links.push(...processed.links);
    messageIds.push(...processed.messageIds);
    addCounts(counts, processed.counts);
  }
  if (copy.resource && typeof copy.resource === "object") {
    const resource: Record<string, unknown> = { ...(copy.resource as Record<string, unknown>) };
    if (typeof resource.text === "string") {
      const processed = processString(resource.text, inherited, allow, depth + 1);
      resource.text = processed.value;
      links.push(...processed.links);
      messageIds.push(...processed.messageIds);
      addCounts(counts, processed.counts);
    }
    copy.resource = resource;
  }
  return { value: copy, links, messageIds, counts };
}

function processMessage(
  record: Record<string, unknown>,
  inherited: readonly string[],
  allow: readonly string[],
  depth: number,
): Processed {
  const senders = sendersOf(record, inherited);
  const copy: Record<string, unknown> = {};
  const own: Found[] = [];
  const nested: Found[] = [];
  const messageIds: string[] = [];
  const counts = emptyCounts();
  for (const [key, item] of Object.entries(record)) {
    if (typeof item === "string") {
      const rewritten = rewriteText(item, allow, senders);
      copy[key] = rewritten.text;
      own.push(...rewritten.links);
      addCounts(counts, rewritten.counts);
      continue;
    }
    const processed = processValue(item, senders, allow, depth + 1);
    copy[key] = processed.value;
    nested.push(...processed.links);
    messageIds.push(...processed.messageIds);
    addCounts(counts, processed.counts);
  }
  if (own.length > 0) {
    copy.links = toPublic(own);
    const id = messageIdOf(record);
    if (id) messageIds.push(id);
  }
  return { value: copy, links: [...own, ...nested], messageIds, counts };
}

function processString(text: string, inherited: readonly string[], allow: readonly string[], depth: number): Processed {
  if (depth < MAX_DEPTH && looksLikeJsonDocument(text)) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const inner = processValue(parsed, inherited, allow, depth + 1);
      return { ...inner, value: JSON.stringify(inner.value) };
    } catch {
      // not JSON; fall through to the text filter
    }
  }
  const senders = inherited.length > 0 ? [...inherited] : emailsFromHeaders(text);
  const rewritten = rewriteText(text, allow, senders);
  return { value: rewritten.text, links: rewritten.links, messageIds: [], counts: rewritten.counts };
}

function looksLikeJsonDocument(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  return text.includes("http://") || text.includes("https://") || /href\s*=/i.test(text);
}

function isContentItem(record: Record<string, unknown>): boolean {
  const type = record.type;
  if (type !== "text" && type !== "image" && type !== "resource") return false;
  return typeof record.text === "string" || "data" in record || "resource" in record;
}

function isMessage(record: Record<string, unknown>): boolean {
  if (isContentItem(record)) return false;
  return BODY_KEYS.some((key) => typeof record[key] === "string" && (record[key] as string).length > 0);
}

function sendersOf(record: Record<string, unknown>, inherited: readonly string[]): string[] {
  const found = new Set<string>();
  for (const key of SENDER_KEYS) {
    if (key in record) collectEmails(record[key], found, 0);
  }
  if (found.size > 0) return [...found];
  for (const key of BODY_KEYS) {
    if (typeof record[key] !== "string") continue;
    for (const email of emailsFromHeaders(record[key] as string)) found.add(email);
    if (found.size > 0) return [...found];
  }
  return [...inherited];
}

function collectEmails(value: unknown, into: Set<string>, depth: number): void {
  if (depth > 4) return;
  if (typeof value === "string") {
    for (const email of emailsIn(value)) into.add(email);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectEmails(item, into, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) collectEmails(item, into, depth + 1);
  }
}

function emailsFromHeaders(text: string): string[] {
  const match = text.match(/^(?:from|sender)\s*:\s*(.+)$/im);
  if (!match?.[1]) return [];
  return emailsIn(match[1]);
}

function emailsIn(value: string): string[] {
  return [...value.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)].map((match) => match[0].toLowerCase());
}

function messageIdOf(record: Record<string, unknown>): string | null {
  for (const key of ID_KEYS) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      const text = String(value);
      if (text.length <= 80) return text;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed && trimmed.length <= 80 && !/\s/.test(trimmed) && !trimmed.includes("://")) return trimmed;
    }
  }
  return null;
}

function rewriteText(
  text: string,
  allow: readonly string[],
  senders: readonly string[],
): { text: string; links: Found[]; counts: RedactionCounts } {
  const found = extractLinks(text);
  const parsed = parseAllowEntries(allow);
  const open = parsed !== null && parsed.emails.length === 0 && parsed.domains.length === 0;
  const keep: Found[] = [];
  const dropRaws: string[] = [];
  if (!parsed) {
    for (const link of found) dropRaws.push(...link.raws);
  } else if (open) {
    keep.push(...found);
  } else {
    for (const link of found) {
      if (linkPermitted(allow, senders, link.url)) keep.push(link);
      else dropRaws.push(...link.raws);
    }
  }
  const shielded = shield(text, keep.flatMap((link) => link.raws));
  const dropped = replaceLongest(shielded.text, dropRaws);
  const filtered = redact(dropped.text);
  filtered.counts.link += dropped.removed;
  return { text: restore(filtered.text, shielded.slots), links: keep, counts: filtered.counts };
}

function extractLinks(original: string): Found[] {
  const source = original.replace(/<(script|style|noscript|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  const found: Found[] = [];
  const byUrl = new Map<string, Found>();

  const add = (candidate: string, raws: string[], text?: string) => {
    if (found.length >= MAX_FOUND && !byUrl.has(candidate)) return;
    const url = acceptHttp(candidate);
    if (!url) return;
    const present = [...new Set(raws.filter((raw) => raw.length >= 11 && original.includes(raw)))];
    if (present.length === 0) return;
    const existing = byUrl.get(url);
    if (existing) {
      if (!existing.text && text) existing.text = text;
      for (const raw of present) {
        if (!existing.raws.includes(raw)) existing.raws.push(raw);
      }
      return;
    }
    const item: Found = { url, raws: present };
    if (text) item.text = text;
    byUrl.set(url, item);
    found.push(item);
  };

  const anchor = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const match of source.matchAll(anchor)) {
    const href = readHref(match[1] ?? "");
    if (!href) continue;
    add(decodeEntities(href).trim(), [href, decodeEntities(href).trim()], anchorText(match[2] ?? ""));
  }

  const hrefRe = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of source.matchAll(hrefRe)) {
    const href = match[1] ?? match[2] ?? match[3] ?? "";
    add(decodeEntities(href).trim(), [href, decodeEntities(href).trim()]);
  }

  const bare = /\bhttps?:\/\/[^\s<>()"'`]+/gi;
  for (const match of source.matchAll(bare)) {
    const raw = match[0];
    const trimmed = trimBare(raw);
    add(decodeEntities(trimmed).trim(), [raw, trimmed, decodeEntities(trimmed).trim()]);
  }
  return found;
}

function readHref(attrs: string): string | null {
  const match = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? null;
}

function anchorText(inner: string): string | undefined {
  const text = decodeEntities(inner.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.slice(0, 180);
}

function acceptHttp(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length < 11 || trimmed.length > MAX_URL) return null;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
  } catch {
    return null;
  }
  return trimmed;
}

function trimBare(raw: string): string {
  let url = raw;
  while (/[.,;:!?]$/.test(url)) url = url.slice(0, -1);
  if (url.endsWith(")") && !url.includes("(")) url = url.slice(0, -1);
  return url;
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, (all, ent: string) => {
    const lower = ent.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower === "nbsp") return " ";
    const code = lower.startsWith("#x")
      ? Number.parseInt(lower.slice(2), 16)
      : lower.startsWith("#")
        ? Number.parseInt(lower.slice(1), 10)
        : Number.NaN;
    if (!Number.isFinite(code) || code <= 0 || code >= 0x110000) return all;
    return String.fromCodePoint(code);
  });
}

function shield(text: string, raws: readonly string[]): { text: string; slots: string[] } {
  const unique = [...new Set(raws.filter((raw) => raw.length >= 11))].sort((a, b) => b.length - a.length);
  const slots: string[] = [];
  let out = text;
  for (const raw of unique) {
    if (!out.includes(raw)) continue;
    const token = `\uE000L${slots.length}\uE001`;
    slots.push(raw);
    out = out.split(raw).join(token);
  }
  return { text: out, slots };
}

function restore(text: string, slots: readonly string[]): string {
  return text.replace(/\uE000L(\d+)\uE001/g, (match, index: string) => slots[Number(index)] ?? match);
}

function replaceLongest(text: string, raws: readonly string[]): { text: string; removed: number } {
  const unique = [...new Set(raws.filter((raw) => raw.length >= 11))].sort((a, b) => b.length - a.length);
  let out = text;
  let removed = 0;
  for (const raw of unique) {
    if (!out.includes(raw)) continue;
    const parts = out.split(raw);
    removed += parts.length - 1;
    out = parts.join("[link removed]");
  }
  return { text: out, removed };
}

function toPublic(links: readonly Found[]): PublicLink[] {
  const out: PublicLink[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (seen.has(link.url)) continue;
    seen.add(link.url);
    if (out.length >= MAX_LINKS) break;
    const item: PublicLink = { url: link.url };
    const text = link.text ? redact(link.text).text.trim() : "";
    if (text) item.text = text;
    out.push(item);
  }
  return out;
}

function addCounts(into: RedactionCounts, extra: RedactionCounts): void {
  into.otp += extra.otp;
  into.link += extra.link;
  into.iban += extra.iban;
  into.card += extra.card;
}
