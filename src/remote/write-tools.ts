//
//  write-tools.ts
//  AppleMailMCP
//
//  Calendar and Reminders write tools. They are registered only while that
//  source's write toggle is on. Mail writes are the mail server's own tools
//  (policy.ts, #112), and Messages has none.
//  Argument checks and the allowlist run before EventKit is called. The read
//  backends never see these calls.
//

import type { AuditFn } from "./audit.ts";
import type { ExposedTool } from "./dispatch.ts";
import type { BridgeRequest, EventKitClient, EventKitResult } from "./eventkit.ts";
import { redact } from "./redact.ts";
import { formatAmbiguous, formatTargetMiss, type AliasKind } from "./store-ids.ts";
import { resolveInstant, resolveWhen } from "./when.ts";
import {
  calendarWriteEnabled,
  formatAllowlist,
  matchesAllowlist,
  remindersWriteEnabled,
  type WriteConfig,
} from "./writes.ts";

const MAX_TITLE = 500;
const MAX_NOTES = 8_000;
const MAX_LOCATION = 500;
const MAX_NAME = 200;
const MAX_ID = 1024;
const MAX_ALARMS = 8;
const MAX_ALARM_MINUTES = 28 * 24 * 60;

const PRIORITY_NAMES: Record<string, number> = {
  none: 0,
  high: 1,
  medium: 5,
  low: 9,
};

type ToolError = { isError: true; content: Array<{ type: "text"; text: string }> };
type ToolOk = { content: Array<{ type: "text"; text: string }> };

type Schema = {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
};

const whenProps = {
  start: { type: "string", description: "YYYY-MM-DD for all-day, or YYYY-MM-DDTHH:mm:ss with optional Z or offset." },
  end: { type: "string", description: "Same shape as start. All-day end is exclusive. Omit it for a one-day all-day event." },
  timeZone: { type: "string", description: "IANA name such as Europe/Brussels. Used when start and end have no offset." },
  allDay: { type: "boolean" },
  calendar: {
    type: "string",
    description:
      "Calendar name, the id from cal.list_calendars, or an EventKit id. Omit to use the Calendar app's default calendar.",
  },
  location: { type: "string" },
  notes: { type: "string" },
  alarms: {
    type: "array",
    description:
      "Minutes before the start. Omit to keep the calendar's default alert. An empty array means no alerts.",
    items: { type: "integer", minimum: 0, maximum: MAX_ALARM_MINUTES },
    maxItems: MAX_ALARMS,
  },
};

const eventFields: Schema = {
  type: "object",
  properties: {
    title: { type: "string" },
    ...whenProps,
  },
  required: ["title", "start"],
};

const updateEventFields: Schema = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description:
        "Id from cal.get_event or cal.search_events. Either the numeric id or the uid from that result.",
    },
    title: { type: "string" },
    ...whenProps,
    span: { type: "string", enum: ["this", "future"], description: "this occurrence, or this and future occurrences. Default this." },
    occurrence: { type: "string", description: "Start of the instance, required to pick one repeat." },
  },
  required: ["id"],
};

const deleteEventFields: Schema = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description:
        "Id from cal.get_event or cal.search_events. Either the numeric id or the uid from that result.",
    },
    span: {
      type: "string",
      enum: ["this", "future"],
      description: "this deletes this occurrence. future deletes this occurrence and those after it.",
    },
    occurrence: { type: "string", description: "Start of the instance when the event repeats." },
  },
  required: ["id", "span"],
};

const reminderFields: Schema = {
  type: "object",
  properties: {
    title: { type: "string" },
    list: {
      type: "string",
      description:
        "List name, the id from reminders.list_reminder_lists, or an EventKit id. Omit to use the Reminders app's default list.",
    },
    due: { type: "string", description: "YYYY-MM-DD or a date-time. Omit for no due date." },
    timeZone: { type: "string", description: "IANA name when due has no offset." },
    notes: { type: "string" },
    priority: {
      description: "none, low, medium, high, or an integer 0–9 (0 none, 1 high, 5 medium, 9 low).",
    },
  },
  required: ["title"],
};

const updateReminderFields: Schema = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description:
        "Id from reminders.get_reminder or reminders.search_reminders. A numeric row id or the text id both work.",
    },
    title: { type: "string" },
    list: { type: "string" },
    due: { type: ["string", "null"], description: "A date or date-time. null clears the due date." },
    timeZone: { type: "string" },
    notes: { type: "string" },
    priority: { description: "none, low, medium, high, or 0–9." },
    completed: { type: "boolean", description: "true marks the reminder complete. false marks it incomplete." },
  },
  required: ["id"],
};

const deleteReminderFields: Schema = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description:
        "Id from reminders.get_reminder or reminders.search_reminders. A numeric row id or the text id both work.",
    },
  },
  required: ["id"],
};

type WriteTool = {
  name: string;
  description: string;
  inputSchema: Schema;
  annotations: { readOnlyHint: false; destructiveHint: boolean; idempotentHint: boolean };
  enabled(config: WriteConfig): boolean;
};

const WRITE_TOOLS: readonly WriteTool[] = [
  {
    name: "cal.create_event",
    description:
      "Create a calendar event. Calendar write must be on. Omit calendar to use the Calendar app's default calendar. start and end are YYYY-MM-DD for all-day events, or a date-time. Without an offset, timeZone is an IANA name and otherwise this Mac's zone. Omit alarms to keep that calendar's default alert; pass an empty alarms array for no alerts. A non-empty calendar allowlist is the only set of calendars this can change, including the default.",
    inputSchema: eventFields,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    enabled: calendarWriteEnabled,
  },
  {
    name: "cal.update_event",
    description:
      "Change an existing event by id. The id may be the numeric id or the uid from cal.search_events or cal.get_event. Only fields you pass are changed. span is this (default) or future. For a repeating event, pass occurrence as that instance's start. Omit alarms to leave alerts unchanged. An empty alarms array removes every alert, including the calendar's default.",
    inputSchema: updateEventFields,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    enabled: calendarWriteEnabled,
  },
  {
    name: "cal.delete_event",
    description:
      "Delete an event by id. The id may be the numeric id or the uid from cal.search_events or cal.get_event. span is required: this (this occurrence) or future (this and following occurrences). For a repeating event, pass occurrence as that instance's start.",
    inputSchema: deleteEventFields,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    enabled: calendarWriteEnabled,
  },
  {
    name: "reminders.create_reminder",
    description:
      "Create a reminder. Reminders write must be on. Omit list to use the Reminders app's default list. list may also be a list name or the id from reminders.list_reminder_lists. due is a date or date-time. priority is none, low, medium, high, or 0–9. A non-empty list allowlist is the only set of lists this can change, including the default. A list that exists only On My Mac is not writable while iCloud Reminders is on.",
    inputSchema: reminderFields,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    enabled: remindersWriteEnabled,
  },
  {
    name: "reminders.update_reminder",
    description:
      "Change a reminder by id from reminders.get_reminder or reminders.search_reminders, including a numeric row id. completed true or false marks it complete or incomplete. Omitting completed does not change whether it is complete. due null clears the due date. Only fields you pass are changed.",
    inputSchema: updateReminderFields,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    enabled: remindersWriteEnabled,
  },
  {
    name: "reminders.delete_reminder",
    description:
      "Delete a reminder by id from reminders.get_reminder or reminders.search_reminders, including a numeric row id.",
    inputSchema: deleteReminderFields,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    enabled: remindersWriteEnabled,
  },
];

export function isGatewayWriteTool(name: string): boolean {
  return WRITE_TOOLS.some((tool) => tool.name === name);
}

export function listWriteTools(config: WriteConfig): Array<{
  name: string;
  description: string;
  inputSchema: Schema;
  annotations: { readOnlyHint: false; destructiveHint: boolean; idempotentHint: boolean };
}> {
  return WRITE_TOOLS.filter((tool) => tool.enabled(config)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
  }));
}

function toolError(text: string): ToolError {
  const filtered = redact(text).text.slice(0, 1500);
  return { isError: true, content: [{ type: "text", text: filtered }] };
}

function toolOk(text: string): ToolOk {
  return { content: [{ type: "text", text: redact(text).text }] };
}

function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function plainText(value: unknown, max: number, label: string): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof value !== "string") return { ok: false, message: `${label} must be a string.` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, message: `${label} is empty.` };
  if (trimmed.length > max) return { ok: false, message: `${label} is too long.` };
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, message: `${label} contains a control character.` };
  }
  return { ok: true, value: trimmed };
}

function optionalText(
  args: Record<string, unknown>,
  key: string,
  max: number,
  allowEmpty = false,
): { ok: true; value?: string } | { ok: false; message: string } {
  if (!(key in args) || args[key] === undefined) return { ok: true };
  if (typeof args[key] !== "string") return { ok: false, message: `${key} must be a string.` };
  const trimmed = (args[key] as string).trim();
  if (!trimmed) {
    if (allowEmpty) return { ok: true, value: "" };
    return { ok: false, message: `${key} is empty.` };
  }
  if (trimmed.length > max) return { ok: false, message: `${key} is too long.` };
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, message: `${key} contains a control character.` };
  }
  return { ok: true, value: trimmed };
}

function optionalId(value: unknown): { ok: true; value: string } | { ok: false; message: string } {
  return plainText(value, MAX_ID, "id");
}

function optionalBool(args: Record<string, unknown>, key: string): { ok: true; value?: boolean } | { ok: false; message: string } {
  if (!(key in args) || args[key] === undefined) return { ok: true };
  if (typeof args[key] !== "boolean") return { ok: false, message: `${key} must be a boolean.` };
  return { ok: true, value: args[key] as boolean };
}

function parseAlarms(value: unknown): { ok: true; value: number[] } | { ok: false; message: string } {
  if (!Array.isArray(value)) return { ok: false, message: "alarms must be an array of whole minutes." };
  if (value.length > MAX_ALARMS) return { ok: false, message: `At most ${MAX_ALARMS} alarms.` };
  const minutes: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isInteger(item) || item < 0 || item > MAX_ALARM_MINUTES) {
      return { ok: false, message: `alarms are whole minutes from 0 to ${MAX_ALARM_MINUTES}.` };
    }
    minutes.push(item);
  }
  return { ok: true, value: minutes };
}

function parsePriority(value: unknown): { ok: true; value: number } | { ok: false; message: string } {
  if (typeof value === "string") {
    const mapped = PRIORITY_NAMES[value.trim().toLowerCase()];
    if (mapped === undefined) return { ok: false, message: "priority must be none, low, medium, high, or an integer 0–9." };
    return { ok: true, value: mapped };
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9) {
    return { ok: true, value };
  }
  return { ok: false, message: "priority must be none, low, medium, high, or an integer 0–9." };
}

function parseSpan(value: unknown, required: boolean): { ok: true; value?: "this" | "future" } | { ok: false; message: string } {
  if (value === undefined) {
    if (required) {
      return {
        ok: false,
        message: 'delete_event needs span "this" (this occurrence) or "future" (this and future occurrences).',
      };
    }
    return { ok: true };
  }
  if (value !== "this" && value !== "future") {
    return { ok: false, message: 'span must be "this" or "future".' };
  }
  return { ok: true, value };
}

function summaryOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const clean = redact(value.replace(/[\r\n]+/g, " ")).text.trim();
  return clean ? clean.slice(0, 80) : undefined;
}

function deny(message: string): { error: string } {
  return { error: message };
}

function gateCalendar(config: WriteConfig): { error: string } | null {
  if (!config.calendarsValid) {
    return deny("Calendar write is off because the calendar allowlist in the remote settings is invalid.");
  }
  if (!config.cal) {
    return deny("Remote Calendar write is off. Turn it on in the AppleMailMCP menu, or run applemail-remote write cal on.");
  }
  return null;
}

function gateReminders(config: WriteConfig): { error: string } | null {
  if (!config.listsValid) {
    return deny("Reminders write is off because the list allowlist in the remote settings is invalid.");
  }
  if (!config.reminders) {
    return deny("Remote Reminders write is off. Turn it on in the AppleMailMCP menu, or run applemail-remote write reminders on.");
  }
  return null;
}

function pickCalendar(
  args: Record<string, unknown>,
  allow: readonly string[],
): { ok: true; calendar?: string } | { ok: false; message: string } {
  const named = optionalText(args, "calendar", MAX_NAME);
  if (!named.ok) return named;
  if (!named.value) return { ok: true };
  if (allow.length > 0 && !matchesAllowlist(allow, named.value)) {
    return { ok: false, message: `Calendar "${named.value}" is not on the write allowlist (${formatAllowlist(allow)}).` };
  }
  return { ok: true, calendar: named.value };
}

function pickList(
  args: Record<string, unknown>,
  allow: readonly string[],
): { ok: true; list?: string } | { ok: false; message: string } {
  const named = optionalText(args, "list", MAX_NAME);
  if (!named.ok) return named;
  if (!named.value) return { ok: true };
  if (allow.length > 0 && !matchesAllowlist(allow, named.value)) {
    return { ok: false, message: `List "${named.value}" is not on the write allowlist (${formatAllowlist(allow)}).` };
  }
  return { ok: true, list: named.value };
}

function buildCreateEvent(args: Record<string, unknown>, config: WriteConfig): { request: BridgeRequest } | { error: string } {
  const blocked = gateCalendar(config);
  if (blocked) return blocked;
  const title = plainText(args.title, MAX_TITLE, "title");
  if (!title.ok) return deny(title.message === "title must be a string." ? "create_event needs a title." : title.message);
  if (typeof args.start !== "string" || !args.start.trim()) return deny("create_event needs a start.");
  const allDay = optionalBool(args, "allDay");
  if (!allDay.ok) return deny(allDay.message);
  const zone = optionalText(args, "timeZone", 80);
  if (!zone.ok) return deny(zone.message);
  const when = resolveWhen(
    {
      start: args.start,
      end: typeof args.end === "string" ? args.end : undefined,
      allDay: allDay.value === true,
      timeZone: zone.value,
    },
    localZone(),
  );
  if (!when.ok) return deny(when.message);
  const calendar = pickCalendar(args, config.calendars);
  if (!calendar.ok) return deny(calendar.message);
  const location = optionalText(args, "location", MAX_LOCATION);
  if (!location.ok) return deny(location.message);
  const notes = optionalText(args, "notes", MAX_NOTES);
  if (!notes.ok) return deny(notes.message);
  let alarms: number[] | undefined;
  if ("alarms" in args && args.alarms !== undefined) {
    const parsed = parseAlarms(args.alarms);
    if (!parsed.ok) return deny(parsed.message);
    alarms = parsed.value;
  }
  return {
    request: {
      op: "create_event",
      allow: [...config.calendars],
      title: title.value,
      start: when.start,
      end: when.end,
      allDay: when.allDay,
      timeZone: when.timeZone,
      calendar: calendar.calendar,
      location: location.value,
      notes: notes.value,
      alarms,
    },
  };
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

type TimePatch = { start?: string; end?: string; allDay?: boolean; timeZone?: string };

function applyEventTime(
  args: Record<string, unknown>,
  allDay: boolean | undefined,
  zone: string | undefined,
): TimePatch | { error: string } {
  const hasStart = "start" in args && args.start !== undefined;
  const hasEnd = "end" in args && args.end !== undefined;
  if (!hasStart && !hasEnd && allDay === undefined) return {};
  if (allDay === true) {
    if (typeof args.start !== "string") return { error: "An all-day event needs a start date." };
    const when = resolveWhen(
      { start: args.start, end: typeof args.end === "string" ? args.end : undefined, allDay: true, timeZone: zone },
      localZone(),
    );
    if (!when.ok) return { error: when.message };
    return { start: when.start, end: when.end, allDay: true, timeZone: when.timeZone };
  }
  if (hasStart && hasEnd) {
    if (typeof args.start !== "string" || typeof args.end !== "string") return { error: "start and end must be strings." };
    if (DATE_ONLY.test(args.start.trim()) || DATE_ONLY.test(args.end.trim())) {
      return { error: "Timed events need a start and end time, or set allDay to true." };
    }
    const when = resolveWhen({ start: args.start, end: args.end, allDay: false, timeZone: zone }, localZone());
    if (!when.ok) return { error: when.message };
    return { start: when.start, end: when.end, allDay: allDay === false ? false : undefined, timeZone: when.timeZone };
  }
  if (hasStart) {
    if (typeof args.start !== "string") return { error: "start must be a string." };
    if (DATE_ONLY.test(args.start.trim())) return { error: "Timed events need a start time, or set allDay to true." };
    const instant = resolveInstant(args.start, zone, localZone());
    if (!instant) return { error: "start is not a date or time." };
    return { start: instant, allDay: allDay === false ? false : undefined };
  }
  if (hasEnd) {
    if (typeof args.end !== "string") return { error: "end must be a string." };
    if (DATE_ONLY.test(args.end.trim())) return { error: "Timed events need an end time, or set allDay to true." };
    const instant = resolveInstant(args.end, zone, localZone());
    if (!instant) return { error: "end is not a date or time." };
    return { end: instant, allDay: allDay === false ? false : undefined };
  }
  return { allDay: false };
}

type DuePatch = { due?: string; dueDateOnly?: boolean; clearDue?: boolean };

function applyDue(
  args: Record<string, unknown>,
  zone: string | undefined,
  allowClear: boolean,
): DuePatch | { error: string } {
  if (!("due" in args) || args.due === undefined) return {};
  if (args.due === null) {
    if (!allowClear) return { error: "due must be a date or time." };
    return { clearDue: true };
  }
  if (typeof args.due !== "string") return { error: "due must be a date or time." };
  const trimmed = args.due.trim();
  if (DATE_ONLY.test(trimmed)) {
    if (!resolveInstant(trimmed, zone, localZone())) return { error: "due is not a date or time." };
    return { due: trimmed, dueDateOnly: true };
  }
  const instant = resolveInstant(trimmed, zone, localZone());
  if (!instant) return { error: "due is not a date or time." };
  return { due: instant };
}

const EVENT_MUTATIONS = ["title", "start", "end", "timeZone", "allDay", "calendar", "location", "notes", "alarms"] as const;

function buildUpdateEvent(args: Record<string, unknown>, config: WriteConfig): { request: BridgeRequest } | { error: string } {
  const blocked = gateCalendar(config);
  if (blocked) return blocked;
  const id = optionalId(args.id);
  if (!id.ok) return deny("update_event needs an id.");
  if (!EVENT_MUTATIONS.some((key) => key in args && args[key] !== undefined)) {
    return deny("update_event needs at least one field to change.");
  }
  const request: BridgeRequest = { op: "update_event", allow: [...config.calendars], id: id.value };
  if ("title" in args) {
    const title = plainText(args.title, MAX_TITLE, "title");
    if (!title.ok) return deny(title.message);
    request.title = title.value;
  }
  const allDay = optionalBool(args, "allDay");
  if (!allDay.ok) return deny(allDay.message);
  if (allDay.value !== undefined) request.allDay = allDay.value;
  const zone = optionalText(args, "timeZone", 80);
  if (!zone.ok) return deny(zone.message);
  if (zone.value) request.timeZone = zone.value;
  const timeChange = applyEventTime(args, allDay.value, zone.value);
  if ("error" in timeChange) return timeChange;
  if (timeChange.start) request.start = timeChange.start;
  if (timeChange.end) request.end = timeChange.end;
  if (timeChange.allDay !== undefined) request.allDay = timeChange.allDay;
  if (timeChange.timeZone) request.timeZone = timeChange.timeZone;
  if ("calendar" in args) {
    const calendar = pickCalendar(args, config.calendars);
    if (!calendar.ok) return deny(calendar.message);
    if (!calendar.calendar) return deny("calendar must be a non-empty string.");
    request.calendar = calendar.calendar;
  }
  const location = optionalText(args, "location", MAX_LOCATION, true);
  if (!location.ok) return deny(location.message);
  if (location.value !== undefined) request.location = location.value;
  const notes = optionalText(args, "notes", MAX_NOTES, true);
  if (!notes.ok) return deny(notes.message);
  if (notes.value !== undefined) request.notes = notes.value;
  if ("alarms" in args && args.alarms !== undefined) {
    const alarms = parseAlarms(args.alarms);
    if (!alarms.ok) return deny(alarms.message);
    request.alarms = alarms.value;
  }
  const span = parseSpan(args.span, false);
  if (!span.ok) return deny(span.message);
  request.span = span.value ?? "this";
  if ("occurrence" in args && args.occurrence !== undefined) {
    if (typeof args.occurrence !== "string") return deny("occurrence must be a date or time.");
    const instant = resolveInstant(args.occurrence, zone.value, localZone());
    if (!instant) return deny("occurrence is not a date or time.");
    request.occurrence = instant;
  }
  return { request };
}

function buildDeleteEvent(args: Record<string, unknown>, config: WriteConfig): { request: BridgeRequest } | { error: string } {
  const blocked = gateCalendar(config);
  if (blocked) return blocked;
  const id = optionalId(args.id);
  if (!id.ok) return deny("delete_event needs an id.");
  const span = parseSpan(args.span, true);
  if (!span.ok || !span.value) return deny(span.ok ? "delete_event needs a span." : span.message);
  const request: BridgeRequest = {
    op: "delete_event",
    allow: [...config.calendars],
    id: id.value,
    span: span.value,
  };
  if ("occurrence" in args && args.occurrence !== undefined) {
    if (typeof args.occurrence !== "string") return deny("occurrence must be a date or time.");
    const zone = typeof args.timeZone === "string" ? args.timeZone : undefined;
    const instant = resolveInstant(args.occurrence, zone, localZone());
    if (!instant) return deny("occurrence is not a date or time.");
    request.occurrence = instant;
    if (zone) request.timeZone = zone;
  }
  return { request };
}

function buildCreateReminder(args: Record<string, unknown>, config: WriteConfig): { request: BridgeRequest } | { error: string } {
  const blocked = gateReminders(config);
  if (blocked) return blocked;
  const title = plainText(args.title, MAX_TITLE, "title");
  if (!title.ok) return deny(title.message === "title must be a string." ? "create_reminder needs a title." : title.message);
  const list = pickList(args, config.lists);
  if (!list.ok) return deny(list.message);
  const notes = optionalText(args, "notes", MAX_NOTES);
  if (!notes.ok) return deny(notes.message);
  const zone = optionalText(args, "timeZone", 80);
  if (!zone.ok) return deny(zone.message);
  const request: BridgeRequest = {
    op: "create_reminder",
    allow: [...config.lists],
    title: title.value,
    list: list.list,
    notes: notes.value,
    timeZone: zone.value,
  };
  const due = applyDue(args, zone.value, false);
  if ("error" in due) return deny(due.error);
  if (due.due) request.due = due.due;
  if (due.dueDateOnly) request.dueDateOnly = true;
  if ("priority" in args && args.priority !== undefined) {
    const priority = parsePriority(args.priority);
    if (!priority.ok) return deny(priority.message);
    request.priority = priority.value;
  }
  return { request };
}

const REMINDER_MUTATIONS = ["title", "list", "due", "notes", "priority", "completed"] as const;

function buildUpdateReminder(args: Record<string, unknown>, config: WriteConfig): { request: BridgeRequest } | { error: string } {
  const blocked = gateReminders(config);
  if (blocked) return blocked;
  const id = optionalId(args.id);
  if (!id.ok) return deny("update_reminder needs an id.");
  if (!REMINDER_MUTATIONS.some((key) => key in args && args[key] !== undefined)) {
    return deny("update_reminder needs at least one field to change.");
  }
  const request: BridgeRequest = { op: "update_reminder", allow: [...config.lists], id: id.value };
  if ("title" in args) {
    const title = plainText(args.title, MAX_TITLE, "title");
    if (!title.ok) return deny(title.message);
    request.title = title.value;
  }
  if ("list" in args) {
    const list = pickList(args, config.lists);
    if (!list.ok) return deny(list.message);
    if (!list.list) return deny("list must be a non-empty string.");
    request.list = list.list;
  }
  const notes = optionalText(args, "notes", MAX_NOTES, true);
  if (!notes.ok) return deny(notes.message);
  if (notes.value !== undefined) request.notes = notes.value;
  const zone = optionalText(args, "timeZone", 80);
  if (!zone.ok) return deny(zone.message);
  if (zone.value) request.timeZone = zone.value;
  const due = applyDue(args, zone.value, true);
  if ("error" in due) return due;
  if (due.clearDue) request.clearDue = true;
  if (due.due) request.due = due.due;
  if (due.dueDateOnly) request.dueDateOnly = true;
  if ("priority" in args && args.priority !== undefined) {
    const priority = parsePriority(args.priority);
    if (!priority.ok) return deny(priority.message);
    request.priority = priority.value;
  }
  const completed = optionalBool(args, "completed");
  if (!completed.ok) return deny(completed.message);
  if (completed.value !== undefined) request.completed = completed.value;
  return { request };
}

function buildDeleteReminder(args: Record<string, unknown>, config: WriteConfig): { request: BridgeRequest } | { error: string } {
  const blocked = gateReminders(config);
  if (blocked) return blocked;
  const id = optionalId(args.id);
  if (!id.ok) return deny("delete_reminder needs an id.");
  return { request: { op: "delete_reminder", allow: [...config.lists], id: id.value } };
}

function build(name: string, args: Record<string, unknown>, config: WriteConfig): { request: BridgeRequest } | { error: string } {
  switch (name) {
    case "cal.create_event":
      return buildCreateEvent(args, config);
    case "cal.update_event":
      return buildUpdateEvent(args, config);
    case "cal.delete_event":
      return buildDeleteEvent(args, config);
    case "reminders.create_reminder":
      return buildCreateReminder(args, config);
    case "reminders.update_reminder":
      return buildUpdateReminder(args, config);
    case "reminders.delete_reminder":
      return buildDeleteReminder(args, config);
    default:
      return deny(`Unknown tool: ${name}`);
  }
}

function backendOf(name: string): string {
  return name.startsWith("reminders.") ? "Reminders" : "Calendar";
}

function toolOf(name: string): string {
  const split = name.indexOf(".");
  return split === -1 ? name : name.slice(split + 1);
}

function describeSuccess(name: string, result: Extract<EventKitResult, { ok: true }>, request: BridgeRequest): string {
  const title = result.summary || request.title || "(untitled)";
  const calendar = result.calendar ? ` in calendar ${result.calendar}` : "";
  const list = result.list ? ` in list ${result.list}` : "";
  switch (name) {
    case "cal.create_event":
      return `Created event "${title}" (id ${result.id})${calendar}.`;
    case "cal.update_event":
      return `Updated event "${title}" (id ${result.id})${calendar}.`;
    case "cal.delete_event":
      return `Deleted event "${title}" (id ${result.id})${calendar}, span ${request.span}.`;
    case "reminders.create_reminder":
      return `Created reminder "${title}" (id ${result.id})${list}.`;
    case "reminders.update_reminder": {
      const done =
        request.completed === true ? " Marked complete." : request.completed === false ? " Marked incomplete." : "";
      return `Updated reminder "${title}" (id ${result.id})${list}.${done}`;
    }
    case "reminders.delete_reminder":
      return `Deleted reminder "${title}" (id ${result.id})${list}.`;
    default:
      return `Wrote ${name} (id ${result.id}).`;
  }
}

export type AliasLookup = (needle: string, kind: AliasKind) => string[];

function attachAliases(request: BridgeRequest, lookup: AliasLookup): BridgeRequest {
  const found: string[] = [];
  const take = (needle: string | undefined, kind: AliasKind) => {
    if (!needle) return;
    let extra: string[] = [];
    try {
      extra = lookup(needle, kind);
    } catch {
      extra = [];
    }
    for (const alias of extra) {
      if (!alias || alias === needle || found.includes(alias)) continue;
      found.push(alias);
    }
  };
  if (request.op.includes("reminder")) {
    take(request.list, "list");
    take(request.id, "reminder");
  } else if (request.op !== "defaults") {
    take(request.calendar, "calendar");
    take(request.id, "event");
  }
  if (found.length === 0) return request;
  return { ...request, aliases: found.slice(0, 8) };
}

function explainMiss(request: BridgeRequest, result: Extract<EventKitResult, { ok: false }>): string {
  if (result.miss !== "none" && result.miss !== "ambiguous") return result.message;
  const kind = request.op.includes("reminder") ? "reminder list" : "calendar";
  const quoted = result.message.match(/"([^"]+)"/);
  const fallback = (request.op.includes("reminder") ? request.list : request.calendar) || "that name";
  const name = quoted?.[1] || fallback;
  const choices = result.choices ?? [];
  if (result.miss === "ambiguous") return formatAmbiguous(kind, name, choices);
  return formatTargetMiss(kind, name, choices);
}

export async function dispatchWrite(
  config: WriteConfig,
  client: EventKitClient,
  fullName: string,
  args: Record<string, unknown> | undefined,
  audit: AuditFn,
  lookup: AliasLookup = () => [],
): Promise<ToolError | ToolOk> {
  const raw = args ?? {};
  const built = build(fullName, raw, config);
  const backend = backendOf(fullName);
  const tool = toolOf(fullName);
  const requestedId = typeof raw.id === "string" ? raw.id.slice(0, 80) : undefined;
  const attempted = summaryOf(typeof raw.title === "string" ? raw.title : undefined);
  if ("error" in built) {
    audit({
      event: "write_denied",
      backend,
      tool,
      reason: /^(Remote )?(Calendar|Reminders) write is off/.test(built.error)
        ? built.error.includes("invalid")
          ? "allowlist_invalid"
          : "toggle_off"
        : built.error.includes("not on the write allowlist") || built.error.includes("allowlist has more")
          ? "not_allowlisted"
          : "invalid",
      targetId: requestedId,
      summary: attempted,
    });
    return toolError(built.error);
  }

  let result: EventKitResult;
  try {
    result = await client.call(attachAliases(built.request, lookup));
  } catch {
    audit({ event: "write_failed", backend, tool, reason: "failed", targetId: requestedId, summary: attempted });
    return toolError("EventKit write failed before it returned a result.");
  }

  if (!result.ok) {
    audit({
      event: result.error === "failed" || result.error === "helper_missing" ? "write_failed" : "write_denied",
      backend,
      tool,
      reason: result.error,
      targetId: requestedId ?? undefined,
      summary: attempted,
    });
    return toolError(explainMiss(built.request, result));
  }

  audit({
    event: "write",
    backend,
    tool,
    targetId: result.id.slice(0, 80),
    summary: summaryOf(result.summary) ?? attempted,
    span: built.request.span,
  });
  return toolOk(describeSuccess(fullName, result, built.request));
}

const DEFAULT_TOOLS = [
  {
    key: "cal",
    name: "cal.get_defaults",
    entity: "event" as const,
    label: "Calendar",
    description:
      "Report the Calendar app's default calendar for new events, by name and EventKit id. Shown while Calendar read is on. This does not change anything.",
  },
  {
    key: "reminders",
    name: "reminders.get_defaults",
    entity: "reminder" as const,
    label: "Reminders",
    description:
      "Report the Reminders app's default list for new reminders, by name and EventKit id. Shown while Reminders read is on. This does not change anything.",
  },
];

export function listDefaultTools(exposedKeys: readonly string[]): Array<{
  name: string;
  description: string;
  inputSchema: Schema;
  annotations: { readOnlyHint: true; destructiveHint: false; idempotentHint: true };
}> {
  return DEFAULT_TOOLS.filter((tool) => exposedKeys.includes(tool.key)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }));
}

function defaultTool(name: string): (typeof DEFAULT_TOOLS)[number] | undefined {
  return DEFAULT_TOOLS.find((tool) => tool.name === name);
}

export function isDefaultTool(name: string): boolean {
  return defaultTool(name) !== undefined;
}

export async function dispatchDefaults(
  name: string,
  exposed: readonly ExposedTool[],
  client: EventKitClient,
  audit: AuditFn,
): Promise<ToolError | ToolOk> {
  const spec = defaultTool(name);
  if (!spec || !exposed.some((tool) => tool.key === spec.key)) {
    audit({ event: "call_rejected", tool: name, reason: "not_exposed" });
    return toolError(`Unknown tool: ${name}`);
  }
  const started = Date.now();
  audit({ event: "call", backend: spec.label, tool: "get_defaults", argKeys: [] });
  let result: EventKitResult;
  try {
    result = await client.call({ op: "defaults", entity: spec.entity, allow: [] });
  } catch {
    audit({ event: "call_failed", backend: spec.label, tool: "get_defaults", ms: Date.now() - started, errorType: "Error" });
    return toolError("EventKit could not read the default.");
  }
  if (!result.ok) {
    audit({
      event: "call_failed",
      backend: spec.label,
      tool: "get_defaults",
      ms: Date.now() - started,
      errorType: result.error,
    });
    return toolError(result.message);
  }
  audit({ event: "call_done", backend: spec.label, tool: "get_defaults", ms: Date.now() - started });
  const where = spec.entity === "event" ? result.calendar ?? result.summary : result.list ?? result.summary;
  const source = result.source ? `, ${result.source}` : "";
  const noun = spec.entity === "event" ? "Default calendar" : "Default reminder list";
  return toolOk(`${noun} is ${where} (id ${result.id}${source}).`);
}
