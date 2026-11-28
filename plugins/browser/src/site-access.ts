import { loopbackGrantHostOf } from "../daemon/loopback.js";
import {
  isSiteAction,
  type SiteAccessAction,
  type SiteAccessChallenge,
  type ToolOp,
} from "../daemon/protocol.js";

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
