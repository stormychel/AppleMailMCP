//
//  policy.ts
//  AppleMailMCP
//
//  Read-only boundary for the Apple stdio backends. A backend cannot widen
//  its own reach: write-looking names are dropped, tools without readOnlyHint
//  are dropped, and anything not on the allowlist is dropped. Child processes
//  never receive a write enable flag or the gateway's own secrets, and never
//  read the shared switch file.
//
//  Calendar and Reminders writes are not backend tools. The gateway registers
//  them itself, and only while that source's write toggle is on.
//

export type BackendKey = "mail" | "cal" | "reminders" | "msg" | "notes";

export type BackendSpec = {
  key: BackendKey;
  label: string;
  script: string;
};

export type ToolSummary = {
  name: string;
  description?: string;
  inputSchema: unknown;
  annotations?: { readOnlyHint?: boolean };
};

export const BACKENDS: readonly BackendSpec[] = [
  { key: "mail", label: "Mail", script: "src/server.ts" },
  { key: "cal", label: "Calendar", script: "src/calendar-server.ts" },
  { key: "reminders", label: "Reminders", script: "src/reminders-server.ts" },
  { key: "msg", label: "Messages", script: "src/messages-server.ts" },
  { key: "notes", label: "Notes", script: "src/notes-server.ts" },
];

// Names verified against the servers in this repo for mail, calendar and
// messages. Reminders includes a few read-only aliases so a slightly
// different tool name still works; a name not listed here is never exposed.
export const READ_TOOLS: Record<BackendKey, readonly string[]> = {
  mail: ["search_mail", "get_message", "get_thread", "list_mailboxes", "list_accounts"],
  cal: ["list_calendars", "search_events", "get_event"],
  reminders: [
    "list_lists",
    "list_reminder_lists",
    "list_reminders",
    "search_reminders",
    "get_reminder",
  ],
  msg: ["search_messages", "get_conversation", "list_chats", "list_handles"],
  notes: ["search_notes", "get_note", "list_note_folders"],
};

const WRITE_VERBS = new Set([
  "create",
  "update",
  "delete",
  "send",
  "move",
  "trash",
  "modify",
  "add",
  "remove",
  "set",
  "write",
  "reply",
  "forward",
  "mark",
  "archive",
  "complete",
  "uncomplete",
  "rename",
  "flag",
  "save",
  "post",
  "put",
  "patch",
  "compose",
  "draft",
  "append",
  "insert",
  "share",
]);

export function isWriteToolName(name: string): boolean {
  const parts = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return parts.some((part) => WRITE_VERBS.has(part));
}

export function selectTool(key: string, tool: { name: string; annotations?: { readOnlyHint?: boolean } }): boolean {
  if (isWriteToolName(tool.name)) return false;
  if (tool.annotations?.readOnlyHint !== true) return false;
  const allowed = READ_TOOLS[key as BackendKey];
  if (!allowed) return false;
  return allowed.includes(tool.name);
}

export function exposeTools(
  key: string,
  tools: ToolSummary[],
): { exposed: ToolSummary[]; withheld: string[] } {
  const exposed: ToolSummary[] = [];
  const withheld: string[] = [];
  for (const tool of tools) {
    if (selectTool(key, tool)) exposed.push(tool);
    else withheld.push(tool.name);
  }
  return { exposed, withheld };
}

// What a backend is allowed to see. Anything else — gateway secrets, write
// flags, API keys sitting in the parent environment — is not passed. Write
// flags are not reintroduced as "0": they are simply absent.
const CHILD_ENV_ALLOW = [
  "HOME",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TERM",
  "USER",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "XPC_FLAGS",
  "XPC_SERVICE_NAME",
  "__CF_USER_TEXT_ENCODING",
];

/**
 * The servers read their switches from ~/.config/applemail/config.json when
 * the env var is unset (#80), and HOME is passed, so an absent write flag
 * does not mean off on its own. An empty APPLEMAIL_CONFIG tells them to read
 * no file, which keeps "absent means off" true here.
 */
export const NO_APPLEMAIL_CONFIG = { APPLEMAIL_CONFIG: "" } as const;

/**
 * Environment for a backend child. `*_ENABLE_WRITE` is never passed, and the
 * shared switch file is turned off. The MCP SDK merges this over a small
 * default (HOME, PATH, USER, …); the allowlist is the whole set we add.
 */
export function scrubEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = { ...NO_APPLEMAIL_CONFIG };
  for (const key of CHILD_ENV_ALLOW) {
    const value = source[key];
    if (value === undefined || value.startsWith("()")) continue;
    if (/ENABLE_WRITE|_WRITE$/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export function backendScript(root: string, spec: BackendSpec): string {
  const normalized = root.replace(/\/+$/, "");
  return `${normalized}/${spec.script}`;
}
