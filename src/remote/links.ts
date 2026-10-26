//
//  links.ts
//  AppleMailMCP
//
//  Mail and Messages link switches. They are independent of the read toggles
//  and they default off. Nothing in the environment can turn them on: only
//  the "links" section of the remote settings, which the menu bar and the
//  remote CLI update.
//  An empty allowlist means every sender and every http(s) link. A corrupt
//  allowlist fails closed and leaves today's link stripping in place.
//  Messages links have no effect while Messages read is off, because those
//  tools are not registered.
//

import type { RemoteSettings } from "./settings.ts";

export type LinkTarget = "mail" | "msg";

export type LinksConfig = {
  mail: boolean;
  msg: boolean;
  mailAllow: string[];
  msgAllow: string[];
  mailAllowValid: boolean;
  msgAllowValid: boolean;
};

export type ParsedAllow = {
  emails: string[];
  domains: string[];
};

export const DEFAULT_LINKS: LinksConfig = {
  mail: false,
  msg: false,
  mailAllow: [],
  msgAllow: [],
  mailAllowValid: true,
  msgAllowValid: true,
};

const MAX_ENTRIES = 50;
const MAX_ENTRY = 200;

const MAIL_TOOLS = new Set(["search_mail", "get_message", "get_thread"]);
const MSG_TOOLS = new Set(["search_messages", "get_conversation"]);

export function canonicalLinkTarget(name: string): LinkTarget | null {
  switch (name.trim().toLowerCase()) {
    case "mail":
    case "email":
      return "mail";
    case "msg":
    case "message":
    case "messages":
    case "imessage":
    case "imessages":
      return "msg";
    default:
      return null;
  }
}

export function linksActive(config: LinksConfig, target: LinkTarget): boolean {
  if (target === "mail") return config.mail && config.mailAllowValid;
  return config.msg && config.msgAllowValid;
}

/** Allowlist for a content tool, or null when that source's toggle is off. */
export function policyForTool(fullName: string, config: LinksConfig): { allow: readonly string[] } | null {
  const dot = fullName.indexOf(".");
  if (dot === -1) return null;
  const key = fullName.slice(0, dot);
  const tool = fullName.slice(dot + 1);
  if (key === "mail" && MAIL_TOOLS.has(tool) && linksActive(config, "mail")) return { allow: config.mailAllow };
  if (key === "msg" && MSG_TOOLS.has(tool) && linksActive(config, "msg")) return { allow: config.msgAllow };
  return null;
}

/**
 * An email entry matches that sender exactly. A domain entry matches the
 * sender's domain or the link host, including subdomains. Empty means all.
 * Returns false when the list itself is invalid.
 */
export function linkPermitted(allow: readonly string[], senderEmails: readonly string[], url: string): boolean {
  const parsed = parseAllowEntries(allow);
  if (!parsed) return false;
  return linkPermittedParsed(parsed, senderEmails, url);
}

export function parseAllowEntries(entries: readonly string[]): ParsedAllow | null {
  const emails: string[] = [];
  const domains: string[] = [];
  for (const entry of entries) {
    const kind = classifyEntry(entry);
    if (!kind) return null;
    if ("email" in kind) emails.push(kind.email);
    else domains.push(kind.domain);
  }
  return { emails, domains };
}

export function classifyEntry(entry: string): { email: string } | { domain: string } | null {
  const trimmed = entry.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_ENTRY) return null;
  if (/[\u0000-\u001F\u007F\s]/.test(trimmed)) return null;
  const starSender = trimmed.match(/^\*@(.+)$/);
  if (starSender?.[1]) return domainOnly(starSender[1]);
  if (trimmed.startsWith("@")) return domainOnly(trimmed.slice(1));
  if (trimmed.startsWith("*.")) return domainOnly(trimmed.slice(2));
  if (trimmed.includes("@")) {
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(trimmed)) return null;
    return { email: trimmed };
  }
  return domainOnly(trimmed);
}

function domainOnly(value: string): { domain: string } | null {
  const domain = value.trim().toLowerCase().replace(/\.$/, "");
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)
  ) {
    return null;
  }
  const labels = domain.split(".");
  if (labels.some((label) => label.length === 0 || label.length > 63)) return null;
  if (domain.length > 253) return null;
  return { domain };
}

function linkPermittedParsed(parsed: ParsedAllow, senderEmails: readonly string[], url: string): boolean {
  if (parsed.emails.length === 0 && parsed.domains.length === 0) return true;
  const senders = senderEmails.map((email) => email.trim().toLowerCase()).filter(Boolean);
  if (parsed.emails.some((email) => senders.includes(email))) return true;
  if (parsed.domains.some((domain) => senders.some((email) => domainMatches(email.split("@")[1] ?? "", domain)))) {
    return true;
  }
  const host = hostnameOf(url);
  if (!host) return false;
  return parsed.domains.some((domain) => domainMatches(host, domain));
}

function domainMatches(host: string, domain: string): boolean {
  if (!host || !domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

export function hostnameOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

function parseAllowList(value: unknown, present: boolean): string[] | null {
  if (!present) return [];
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return null;
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !classifyEntry(item)) return null;
    names.push(item.trim());
  }
  return names;
}

export function parseLinks(text: string | null): LinksConfig {
  if (text === null || !text.trim()) return { ...DEFAULT_LINKS, mailAllow: [], msgAllow: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ...DEFAULT_LINKS, mailAllow: [], msgAllow: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_LINKS, mailAllow: [], msgAllow: [] };
  }
  const record = parsed as Record<string, unknown>;
  const mailAllow = parseAllowList(record.mailAllow, "mailAllow" in record);
  const msgAllow = parseAllowList(record.msgAllow, "msgAllow" in record);
  return {
    mail: record.mail === true,
    msg: record.msg === true,
    mailAllow: mailAllow ?? [],
    msgAllow: msgAllow ?? [],
    mailAllowValid: mailAllow !== null,
    msgAllowValid: msgAllow !== null,
  };
}

export function readLinks(settings: RemoteSettings): LinksConfig {
  return parseLinks(settings.section("links"));
}

export const LINKS_FALLBACK = { mail: false, msg: false, mailAllow: [], msgAllow: [] } as const;

export function assertCanEnableLinks(config: LinksConfig, target: LinkTarget): void {
  if (target === "mail" && !config.mailAllowValid) {
    throw new Error("Mail link allowlist in the remote settings is invalid. Fix it before turning Mail links on.");
  }
  if (target === "msg" && !config.msgAllowValid) {
    throw new Error("Messages link allowlist in the remote settings is invalid. Fix it before turning Messages links on.");
  }
}

export function splitAllowlist(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function setLinkAllowlist(current: LinksConfig, name: string, names: readonly string[]): LinksConfig {
  const key = canonicalLinkTarget(name);
  if (!key) {
    throw new Error(`unknown link target "${name}" (expected mail or messages).`);
  }
  if (names.length > MAX_ENTRIES) {
    throw new Error(`allowlist accepts at most ${MAX_ENTRIES} names`);
  }
  const cleaned: string[] = [];
  for (const item of names) {
    if (!classifyEntry(item)) {
      throw new Error(`invalid allowlist entry "${item.slice(0, 40)}"`);
    }
    cleaned.push(item.trim());
  }
  if (key === "mail") return { ...current, mailAllow: cleaned, mailAllowValid: true };
  return { ...current, msgAllow: cleaned, msgAllowValid: true };
}

export function allowlistKey(target: LinkTarget): "mailAllow" | "msgAllow" {
  return target === "mail" ? "mailAllow" : "msgAllow";
}
