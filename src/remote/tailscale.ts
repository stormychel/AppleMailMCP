//
//  tailscale.ts
//  AppleMailMCP
//
//  Interpret `tailscale serve status --json` and `tailscale status --json`.
//  Funnel is public; Serve is tailnet-only. The gateway stays on loopback.
//

export type ExposeMode = "off" | "serve" | "funnel";

export type ServeView = {
  serving: boolean;
  funnel: boolean;
  proxyPort: number | null;
  host: string | null;
};

export function parseServeStatus(json: unknown): ServeView {
  const empty: ServeView = { serving: false, funnel: false, proxyPort: null, host: null };
  if (!json || typeof json !== "object") return empty;
  const record = json as Record<string, unknown>;
  const web = record.Web;
  if (!web || typeof web !== "object") {
    return { ...empty, funnel: funnelOn(record.AllowFunnel) };
  }

  let host: string | null = null;
  let proxyPort: number | null = null;
  for (const [key, value] of Object.entries(web as Record<string, unknown>)) {
    if (!host) host = key.split(":")[0] || null;
    if (!value || typeof value !== "object") continue;
    const handlers = (value as Record<string, unknown>).Handlers;
    if (!handlers || typeof handlers !== "object") continue;
    for (const handler of Object.values(handlers as Record<string, unknown>)) {
      if (!handler || typeof handler !== "object") continue;
      const proxy = (handler as Record<string, unknown>).Proxy;
      if (typeof proxy !== "string") continue;
      const match = proxy.match(/:(\d+)\s*$/);
      if (match) proxyPort = Number(match[1]);
    }
  }

  const serving = host !== null || Object.keys((record.TCP as object) ?? {}).length > 0;
  return {
    serving,
    funnel: funnelOn(record.AllowFunnel),
    proxyPort,
    host,
  };
}

function funnelOn(allow: unknown): boolean {
  if (!allow || typeof allow !== "object") return false;
  return Object.values(allow as Record<string, unknown>).some((value) => value === true);
}

export function parseBackendState(json: unknown): { state: string; dnsName: string | null } {
  if (!json || typeof json !== "object") return { state: "missing", dnsName: null };
  const record = json as Record<string, unknown>;
  const state = typeof record.BackendState === "string" ? record.BackendState : "unknown";
  const self = record.Self;
  let dnsName: string | null = null;
  if (self && typeof self === "object") {
    const name = (self as Record<string, unknown>).DNSName;
    if (typeof name === "string" && name.length > 0) {
      dnsName = name.replace(/\.$/, "");
    }
  }
  return { state, dnsName };
}

/** True when the live serve config already matches the requested mode and port. */
export function serveMatches(json: unknown, mode: ExposeMode, port: number): boolean {
  const view = parseServeStatus(json);
  if (mode === "off") return !view.serving && !view.funnel;
  if (view.proxyPort !== port) return false;
  if (mode === "funnel") return view.funnel && view.serving;
  return view.serving && !view.funnel;
}

export function actualMode(view: ServeView, port: number): ExposeMode | "unknown" {
  if (!view.serving && !view.funnel) return "off";
  if (view.proxyPort !== null && view.proxyPort !== port) return "unknown";
  if (view.funnel) return "funnel";
  if (view.serving) return "serve";
  return "unknown";
}
