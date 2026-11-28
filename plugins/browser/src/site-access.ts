import type { ToolCallContext } from "@capybara-hq/plugin-sdk";
import { loopbackGrantHostOf } from "../daemon/loopback.js";
import {
  isSiteAction,
  type SiteAccessAction,
  type SiteAccessApproval,
  type SiteAccessChallenge,
  type SiteAccessGrant,
  type ToolOp,
} from "../daemon/protocol.js";

// This is the published SDK contract once the core site-access release is available.
export interface SiteAccessDeviceAccess {
  requestSiteAccess(call: ToolCallContext, ask: SiteAccessChallenge & { service: string }): void;
  siteGrants(scope: SiteScope): Promise<SiteGrantView[]>;
  revokeSiteGrant(scope: SiteScope & { origin: string; action: SiteAccessAction }): Promise<void>;
}

export type SiteAccessCall = ToolCallContext & { siteAccess?: SiteAccessApproval };
export type SiteGrantView = SiteAccessGrant & { source: "human"; expiresAt: string };

interface SiteScope {
  orgId: string;
  accountId: string;
  conversationId: string;
  service: string;
}

export function isRemoteSiteOrigin(origin: unknown): origin is string {
  if (typeof origin !== "string" || origin.length > 300) return false;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.origin === origin &&
      loopbackGrantHostOf(parsed.hostname) === undefined
    );
  } catch {
    return false;
  }
}

export function siteActionOf(req: ToolOp): SiteAccessAction | undefined {
  switch (req.op) {
    case "evaluate":
      return "evaluate";
    case "storage":
      return req.action === "list" ? "storage-read" : "storage-clear";
    case "permissions":
      return req.action === "grant" && req.permissions?.includes("clipboard-read")
        ? "permission-grant"
        : undefined;
  }
  return undefined;
}

/** Accept only a bounded challenge for the action the extension actually sent. */
export function validSiteChallenge(value: unknown, req: ToolOp): value is SiteAccessChallenge {
  if (typeof value !== "object" || value === null) return false;
  const { action, origin, detail } = value as Partial<SiteAccessChallenge>;
  return (
    isSiteAction(action) &&
    action === siteActionOf(req) &&
    isRemoteSiteOrigin(origin) &&
    typeof detail === "string" &&
    detail.length > 0 &&
    detail.length <= 20_000
  );
}

export const SITE_ACTION_TEXT = {
  evaluate: "Running a script",
  "storage-read": "Reading site data",
  "storage-clear": "Clearing site data",
  "permission-grant": "Granting clipboard read",
} as const satisfies Record<SiteAccessAction, string>;
