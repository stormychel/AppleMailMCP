//
//  route.ts
//  AppleMailMCP
//
//  Created by Michel Storms on 26/10/2026.
//
//  Where a remote tool call goes: a gateway link tool, or a read tool on one
//  of the backends, with that source's link policy applied.
//

import type { AuditFn } from "./audit.ts";
import { dispatchCall, type ExposedTool, type ToolClient } from "./dispatch.ts";
import { dispatchGetLinks, isGatewayLinkTool } from "./link-tools.ts";
import { DEFAULT_LINKS, policyForTool, type LinksConfig } from "./links.ts";

export type RouteInput = {
  name: string;
  args: Record<string, unknown> | undefined;
  exposed: readonly ExposedTool[];
  clients: ReadonlyMap<string, ToolClient>;
  audit: AuditFn;
  timeoutMs: number;
  hideDeleted?: boolean;
  links?: LinksConfig;
};

export async function routeCall(input: RouteInput): Promise<unknown> {
  const links = input.links ?? DEFAULT_LINKS;
  if (isGatewayLinkTool(input.name)) {
    return dispatchGetLinks({
      args: input.args,
      links,
      exposed: input.exposed,
      clients: input.clients,
      audit: input.audit,
      timeoutMs: input.timeoutMs,
    });
  }
  const policy = policyForTool(input.name, links);
  return dispatchCall(input.exposed, input.clients, input.name, input.args, input.audit, input.timeoutMs, {
    hideDeleted: input.hideDeleted,
    links: policy ? { enabled: true, allow: policy.allow } : undefined,
  });
}
