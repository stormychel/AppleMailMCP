//
//  front.ts
//  AppleMailMCP
//
//  Loopback HTTP front door. Wrong path and wrong token both answer 404 with
//  the same body. The kill switch and the rate limit apply only after that,
//  so a scanner cannot tell them apart from a miss or burn the budget.
//

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";

import { bearerOk, pathOk } from "./auth.ts";
import type { AuditFn } from "./audit.ts";
import type { Slots, TokenBucket } from "./ratelimit.ts";

export type FrontDeps = {
  secretPath: string;
  token: string;
  killSwitchPath: string;
  limiter: TokenBucket;
  slots: Slots;
  maxBodyBytes: number;
  audit: AuditFn;
  handle: (body: unknown, req: IncomingMessage, res: ServerResponse) => Promise<void>;
};

const NOT_FOUND = "not found";

function securityHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function reject(res: ServerResponse, status: number, body: string, extra?: Record<string, string | number>): void {
  securityHeaders(res);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) res.setHeader(key, String(value));
  }
  res.writeHead(status);
  res.end(body);
}

async function readBody(
  req: IncomingMessage,
  max: number,
): Promise<{ ok: true; body: unknown } | { ok: false; reason: "too_large" | "bad_json" }> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > max) return { ok: false, reason: "too_large" };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > max) return { ok: false, reason: "too_large" };
    chunks.push(buf);
  }
  if (size === 0) return { ok: true, body: undefined };
  try {
    return { ok: true, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { ok: false, reason: "bad_json" };
  }
}

export async function handleFront(deps: FrontDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let pathname = "/";
  try {
    pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    pathname = "/";
  }

  if (!pathOk(pathname, deps.secretPath)) {
    deps.audit({ event: "blocked", reason: "bad_path" });
    reject(res, 404, NOT_FOUND);
    return;
  }

  if (!bearerOk(req.headers.authorization, deps.token)) {
    deps.audit({ event: "blocked", reason: "bad_token" });
    reject(res, 404, NOT_FOUND);
    return;
  }

  if (existsSync(deps.killSwitchPath)) {
    deps.audit({ event: "blocked", reason: "kill_switch" });
    reject(res, 503, "service disabled");
    return;
  }

  const slot = deps.limiter.take();
  if (!slot.ok) {
    deps.audit({ event: "blocked", reason: "rate_limited" });
    reject(res, 429, "rate limited", { "Retry-After": slot.retryAfterSec });
    return;
  }

  if (!deps.slots.tryAcquire()) {
    deps.audit({ event: "blocked", reason: "busy" });
    reject(res, 429, "rate limited", { "Retry-After": 1 });
    return;
  }

  try {
    const body = await readBody(req, deps.maxBodyBytes);
    if (!body.ok) {
      deps.audit({ event: "blocked", reason: body.reason });
      reject(res, body.reason === "too_large" ? 413 : 400, "bad request");
      return;
    }
    await deps.handle(body.body, req, res);
  } catch (err) {
    deps.audit({
      event: "request_failed",
      errorType: err instanceof Error ? err.name : "Error",
    });
    if (!res.headersSent) reject(res, 500, "internal error");
  } finally {
    deps.slots.release();
  }
}

export function createFront(deps: FrontDeps): Server {
  return createServer((req, res) => {
    void handleFront(deps, req, res);
  });
}
