//
//  writes.ts
//  AppleMailMCP
//
//  Calendar, Reminders and Mail write switches, plus Mail compose on its own
//  (#112). They are independent of the read toggles and they default off. Nothing in the environment can turn them on:
//  only the "writes" section of the remote settings, which the menu bar and
//  the remote CLI update.
//  An empty allowlist means every calendar or list. A corrupt allowlist fails
//  closed and hides that source's write tools.
//

import type { RemoteSettings } from "./settings.ts";

export type WriteTarget = "cal" | "reminders" | "mail" | "compose";

export type WriteConfig = {
  cal: boolean;
  reminders: boolean;
  /** The mail server's flag, mark read/junk and move tools. */
  mail: boolean;
  /** compose_draft, on its own switch as it is locally. */
  compose: boolean;
  calendars: string[];
  lists: string[];
  calendarsValid: boolean;
  listsValid: boolean;
};

export const DEFAULT_WRITES: WriteConfig = {
  cal: false,
  reminders: false,
  mail: false,
  compose: false,
  calendars: [],
  lists: [],
  calendarsValid: true,
  listsValid: true,
};

const MAX_ENTRIES = 50;
const MAX_ENTRY = 200;

export function canonicalWriteTarget(name: string): WriteTarget | null {
  switch (name.trim().toLowerCase()) {
    case "cal":
    case "calendar":
      return "cal";
    case "reminders":
    case "reminder":
      return "reminders";
    case "mail":
    case "email":
      return "mail";
    case "compose":
    case "draft":
    case "drafts":
      return "compose";
    default:
      return null;
  }
}

export function calendarWriteEnabled(config: WriteConfig): boolean {
  return config.cal && config.calendarsValid;
}

export function remindersWriteEnabled(config: WriteConfig): boolean {
  return config.reminders && config.listsValid;
}

/** Empty allowlist permits every name. Comparison is trimmed and case-insensitive. */
export function matchesAllowlist(allow: readonly string[], name: string): boolean {
  if (allow.length === 0) return true;
  const needle = name.trim().toLocaleLowerCase();
  if (!needle) return false;
  return allow.some((entry) => entry.trim().toLocaleLowerCase() === needle);
}

export function formatAllowlist(allow: readonly string[]): string {
  if (allow.length === 0) return "all";
  const shown = allow.slice(0, 10).join(", ");
  return allow.length > 10 ? `${shown}, …` : shown;
}

function validEntry(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_ENTRY && !/[\u0000-\u001F\u007F]/.test(trimmed);
}

function parseNameList(value: unknown, present: boolean): string[] | null {
  if (!present) return [];
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return null;
  const names: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !validEntry(item)) return null;
    names.push(item.trim());
  }
  return names;
}

export function parseWrites(text: string | null): WriteConfig {
  if (text === null || !text.trim()) return { ...DEFAULT_WRITES, calendars: [], lists: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ...DEFAULT_WRITES, calendars: [], lists: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...DEFAULT_WRITES, calendars: [], lists: [] };
  }
  const record = parsed as Record<string, unknown>;
  const calendars = parseNameList(record.calendars, "calendars" in record);
  const lists = parseNameList(record.lists, "lists" in record);
  return {
    cal: record.cal === true,
    reminders: record.reminders === true,
    mail: record.mail === true,
    compose: record.compose === true,
    calendars: calendars ?? [],
    lists: lists ?? [],
    calendarsValid: calendars !== null,
    listsValid: lists !== null,
  };
}

export function readWrites(settings: RemoteSettings): WriteConfig {
  return parseWrites(settings.section("writes"));
}

export const WRITES_FALLBACK = { cal: false, reminders: false, mail: false, compose: false, calendars: [], lists: [] } as const;

export function assertCanEnable(config: WriteConfig, target: WriteTarget): void {
  if (target === "cal" && !config.calendarsValid) {
    throw new Error("Calendar allowlist in the remote settings is invalid. Fix it before turning Calendar write on.");
  }
  if (target === "reminders" && !config.listsValid) {
    throw new Error("Reminders allowlist in the remote settings is invalid. Fix it before turning Reminders write on.");
  }
}

export function setWrite(current: WriteConfig, name: string, enabled: boolean): WriteConfig {
  const key = canonicalWriteTarget(name);
  if (!key) {
    throw new Error(
      `unknown write target "${name}" (expected cal, reminders, mail or compose). Messages stays read-only.`,
    );
  }
  return { ...current, [key]: enabled };
}

export function splitAllowlist(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function setAllowlist(current: WriteConfig, name: string, names: readonly string[]): WriteConfig {
  const key = canonicalWriteTarget(name);
  if (!key) {
    throw new Error(
      `unknown write target "${name}" (expected cal or reminders). Messages stays read-only.`,
    );
  }
  if (key === "mail" || key === "compose") {
    throw new Error("Mail writes have no allowlist; the toggle is the whole control.");
  }
  if (names.length > MAX_ENTRIES) {
    throw new Error(`allowlist accepts at most ${MAX_ENTRIES} names`);
  }
  const cleaned: string[] = [];
  for (const item of names) {
    if (!validEntry(item)) {
      throw new Error(`invalid allowlist entry "${item.slice(0, 40)}"`);
    }
    cleaned.push(item.trim());
  }
  if (key === "cal") return { ...current, calendars: cleaned, calendarsValid: true };
  return { ...current, lists: cleaned, listsValid: true };
}
