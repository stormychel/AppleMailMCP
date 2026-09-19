//
//  osascript.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 19/09/2026.
//

import { spawnSync } from "node:child_process";

export const DEFAULT_OSASCRIPT = "/usr/bin/osascript";

/**
 * Long enough for the first-run Automation prompt, which osascript waits on
 * while the user reads it, and for an app to launch; short enough that a hung
 * app cannot hold a tool call open indefinitely.
 */
export const DEFAULT_TIMEOUT_MS = 120_000;

export type RunOptions = {
  osascriptPath?: string;
  timeoutMs?: number;
  /** The application the script drives, named in error messages. */
  app: string;
  /** App-specific wording for a failure, tried before the generic explanations. */
  explain?: (message: string) => string | null;
};

/**
 * The one bridge from this repo to an Apple app. Mail's write path, Calendar's
 * create_event and Reminders' create_reminder all go through it.
 *
 * The script is fed on stdin and every value travels as an `on run argv`
 * argument, never interpolated into the source, so a quote or a line break in
 * a subject or title is data and can never become script. Returns stdout,
 * trimmed, or null when the script printed nothing.
 */
export function runOsascript(script: string, args: string[], options: RunOptions): string | null {
  const result = spawnSync(options.osascriptPath ?? DEFAULT_OSASCRIPT, ["-", ...args], {
    input: script,
    encoding: "utf8",
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") {
      const ms = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      throw new Error(
        `${options.app} did not answer within ${ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`}. ` +
          `It may be showing a dialog or be busy; check the app and retry.`,
      );
    }
    throw new Error(`Could not run osascript: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(explainOsascriptFailure(result.stderr ?? "", options));
  }
  const out = (result.stdout ?? "").trim();
  return out.length > 0 ? out : null;
}

export function explainOsascriptFailure(
  stderr: string,
  options: Pick<RunOptions, "app" | "explain">,
): string {
  const message = stderr.trim() || "osascript failed with no output";
  const specific = options.explain?.(message);
  if (specific) {
    return specific;
  }
  if (/-1743|not (allowed|authori[sz]ed)/i.test(message)) {
    return (
      `${options.app} automation is not permitted: ${message}. ` +
      `Grant the host app (Terminal, or Claude Code) control of ${options.app} under ` +
      "System Settings → Privacy & Security → Automation."
    );
  }
  if (/-600|isn['’]t running|not running/i.test(message)) {
    return `${options.app} could not be reached: ${message}. Open ${options.app} and retry.`;
  }
  return message;
}
