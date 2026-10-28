//
//  deleted.ts
//  AppleMailMCP
//
//  Drop messages that live in Trash, Deleted Messages, [Gmail]/Trash or Bin
//  from mail search and thread results. get_message is left alone. A caller
//  that passes includeDeleted still sees them; the gateway strips that flag
//  before the Apple server sees the arguments.
//

const MAILBOX_KEYS = new Set([
  "mailbox",
  "mailboxPath",
  "mailbox_path",
  "folder",
  "folderPath",
  "folder_path",
  "mailboxName",
  "mailbox_name",
]);

const NESTED_PATH_KEYS = ["path", "name", "displayName", "fullPath", "mailbox"];

// Exact path segments, after splitting on / or \. "[Gmail]/Trash" matches
// because its last segment is Trash. Junk and Spam stay.
const DELETED_SEGMENTS = new Set(["trash", "bin", "deleted messages"]);

export function isDeletedMailbox(value: string): boolean {
  const segments = value
    .split(/[/\\]/)
    .map((segment) => segment.trim().toLowerCase())
    .filter((segment) => segment.length > 0);
  return segments.some((segment) => DELETED_SEGMENTS.has(segment));
}

function mailboxStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const found: string[] = [];
  for (const key of NESTED_PATH_KEYS) {
    if (typeof record[key] === "string") found.push(record[key] as string);
  }
  return found;
}

export function isDeletedMessage(record: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (!MAILBOX_KEYS.has(key)) continue;
    if (mailboxStrings(value).some((path) => isDeletedMailbox(path))) return true;
  }
  return false;
}

function filterValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const next: unknown[] = [];
    for (const item of value) {
      const filtered = filterValue(item);
      if (
        filtered &&
        typeof filtered === "object" &&
        !Array.isArray(filtered) &&
        isDeletedMessage(filtered as Record<string, unknown>)
      ) {
        continue;
      }
      next.push(filtered);
    }
    return next;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const filtered = filterValue(item);
      if (
        filtered &&
        typeof filtered === "object" &&
        !Array.isArray(filtered) &&
        isDeletedMessage(filtered as Record<string, unknown>)
      ) {
        continue;
      }
      out[key] = filtered;
    }
    return out;
  }
  return value;
}

function filterJsonText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  try {
    return JSON.stringify(filterValue(JSON.parse(text)));
  } catch {
    return text;
  }
}

/**
 * Remove deleted-mailbox messages from a tool result. JSON embedded in
 * content text is filtered too, because the mail server returns either shape.
 * A message with no mailbox field is kept.
 */
export function omitDeletedMail(result: unknown): unknown {
  if (typeof result === "string") return filterJsonText(result);
  if (!result || typeof result !== "object") return result;
  const copy: Record<string, unknown> = { ...(result as Record<string, unknown>) };
  if (Array.isArray(copy.content)) {
    copy.content = copy.content.map((item) => {
      if (!item || typeof item !== "object") return item;
      const obj: Record<string, unknown> = { ...(item as Record<string, unknown>) };
      if (typeof obj.text === "string") obj.text = filterJsonText(obj.text);
      if (obj.resource && typeof obj.resource === "object") {
        const resource: Record<string, unknown> = { ...(obj.resource as Record<string, unknown>) };
        if (typeof resource.text === "string") resource.text = filterJsonText(resource.text);
        obj.resource = resource;
      }
      return obj;
    });
  }
  if (copy.structuredContent && typeof copy.structuredContent === "object") {
    copy.structuredContent = filterValue(copy.structuredContent);
  }
  return copy;
}

export function includeDeletedRequested(args: Record<string, unknown> | undefined): boolean {
  const value = args?.includeDeleted;
  return value === true || value === "true" || value === 1 || value === "1";
}

export function stripIncludeDeleted(args: Record<string, unknown>): Record<string, unknown> {
  if (!("includeDeleted" in args)) return args;
  const rest = { ...args };
  delete rest.includeDeleted;
  return rest;
}
