// Browser site permission reports, panel grants and the browser_permissions operation (dialogs spec §6).

import { randomBytes } from "node:crypto";
import type { CDPSession, Page } from "playwright-core";
import {
  activeSiteDocument,
  geolocationFrom,
  parseOrigin,
  type RegisterSiteGrant,
  requireSiteAccess,
  SiteAccessRefusal,
  type SiteGrantLease,
} from "../devtools-site.js";
import { loopbackGrantHostOf } from "../loopback.js";
import { PERMISSION_REPORTS_PER_LOAD, permissionInitScript } from "../permissions.js";
import {
  BROWSER_PERMISSIONS,
  type BrowserPermission,
  type GeolocationOverride,
  GRANTABLE_PERMISSIONS,
  REPORTED_PERMISSIONS,
  type ReportedPermission,
  type ToolRequest,
} from "../protocol.js";
import type { ViewportController } from "./capture.js";
import type { SessionCore } from "./core.js";
import { ACTION_TIMEOUT_MS, MAX_PERMISSION_PAIRS, originOf } from "./types.js";

type PermissionsRequest = Extract<ToolRequest, { op: "permissions" }>;

interface ParsedPermissionsInput {
  action: "list" | "grant" | "revoke";
  list: BrowserPermission[];
  nextLocation: GeolocationOverride | undefined;
}

function validatePermissionsInput(req: PermissionsRequest): ParsedPermissionsInput {
  const { action } = req;
  if (action !== "list" && action !== "grant" && action !== "revoke")
    throw new Error("Pass list, grant or revoke to browser_permissions.");
  const list = req.permissions ?? [];
  if (!Array.isArray(list) || !list.every((name) => BROWSER_PERMISSIONS.includes(name)))
    throw new Error(
      "Pass supported browser permissions only. Use browser_permissions with action list to see grants.",
    );
  const nextLocation = geolocationFrom(req.geolocation);
  if (req.geolocation !== undefined && req.geolocation !== null && nextLocation === undefined)
    throw new Error(
      "Pass a latitude from -90 to 90, a longitude from -180 to 180, and a nonnegative accuracy.",
    );
  if (action === "list" && req.geolocation !== undefined)
    throw new Error("Use grant or revoke to change the emulated location.");
  if (action !== "list" && list.length === 0 && req.geolocation === undefined)
    throw new Error("Pass permissions or an emulated location to change.");
  return { action, list, nextLocation };
}

function resolvePermissionTarget(
  req: PermissionsRequest,
  list: readonly BrowserPermission[],
  action: "list" | "grant" | "revoke",
  current: URL | undefined,
): { selected: URL | undefined; onActive: boolean } {
  const selected = req.origin === undefined ? current : parseOrigin(req.origin);
  // Location is tab emulation, so setting it alone needs no site's permission origin.
  if (
    selected === undefined &&
    (req.origin !== undefined || list.length > 0 || action === "list")
  ) {
    throw new Error(
      "Open an HTTP or HTTPS page, or pass a loopback origin to browser_permissions.",
    );
  }
  const onActive = selected !== undefined && selected.origin === current?.origin;
  if (selected !== undefined && !onActive && loopbackGrantHostOf(selected.hostname) === undefined) {
    if (req.siteAccess !== undefined) throw new SiteAccessRefusal();
    throw new Error("Open the requested site's page first, or pass a loopback origin.");
  }
  return { selected, onActive };
}

function formatPermissionsSummary(
  grantNote: string | undefined,
  selected: URL | undefined,
  grants: readonly BrowserPermission[],
  position: GeolocationOverride | undefined,
): string {
  const grantText =
    grants.length > 0 ? grants.map((name) => JSON.stringify(name)).join(", ") : "none";
  return [
    ...(grantNote === undefined ? [] : [grantNote]),
    ...(selected === undefined
      ? []
      : [`Browser grants for ${JSON.stringify(selected.origin)}: ${grantText}.`]),
    position === undefined
      ? "No emulated location."
      : `Location emulated at ${position.latitude}, ${position.longitude} (accuracy ${position.accuracy} m).`,
  ].join("\n");
}

/** Manages browser permission reporting, panel grants and the `permissions` tool operation. */
export class PermissionsController {
  /** The permission binding's per-daemon name (any page can call it: its payload is untrusted). */
  private readonly permissionBinding = `__cbPermission_${randomBytes(8).toString("hex")}`;
  /** Permission reports per page load (capped at PERMISSION_REPORTS_PER_LOAD). */
  private readonly permissionCount = new WeakMap<Page, number>();
  /** Origin–permission pairs the daemon recorded (deduplicated notes; grants only for these). */
  private readonly permissionPairs = new Set<string>();
  /** The pairs recorded on each tab (a viewer grants only for pairs of its tree's tabs). */
  private readonly tabPermissions = new Map<string, Set<string>>();
  private permissionSession: Promise<CDPSession> | undefined;
  private readonly permissionGrants = new Map<string, Set<BrowserPermission>>();
  /** A tree's agent requests wait for these too (the grants its viewers allowed in the panel). */
  private readonly permissionGates = new Map<string, Promise<void>>();

  constructor(
    private readonly core: SessionCore,
    private readonly viewport: ViewportController,
  ) {}

  /**
   * The permission report (dialogs spec §6): an init script wraps the request APIs and calls the
   * binding with the permission name when the page was refused. Never fails the session.
   */
  async installPermissionReports(): Promise<void> {
    try {
      await this.core.ctx.exposeBinding(this.permissionBinding, (source, name: unknown) => {
        this.onPermissionReport(source.page, source.frame.url(), name);
      });
      await this.core.ctx.addInitScript({ content: permissionInitScript(this.permissionBinding) });
    } catch {
      // a closing browser: no reports
    }
  }

  waitGate(root: string): Promise<void> | undefined {
    return this.permissionGates.get(root);
  }

  clearPage(page: Page): void {
    this.permissionCount.delete(page);
  }

  clearTab(tabId: string): void {
    this.tabPermissions.delete(tabId);
  }

  /**
   * A page reported a refused permission request through the binding. Nothing in the payload is
   * trusted but a known permission name: the origin is the calling frame's, reports are capped per
   * page load and in distinct pairs, and only a pair recorded here can be granted later.
   */
  private onPermissionReport(page: Page, frameUrl: string, name: unknown): void {
    if (typeof name !== "string" || !(REPORTED_PERMISSIONS as readonly string[]).includes(name))
      return;
    const permission = name as ReportedPermission;
    const id = this.core.ids.get(page);
    const o = id === undefined ? undefined : this.core.owners.get(id);
    const origin = originOf(frameUrl);
    if (id === undefined || o === undefined || origin === undefined) return;
    const count = (this.permissionCount.get(page) ?? 0) + 1;
    this.permissionCount.set(page, count);
    if (count > PERMISSION_REPORTS_PER_LOAD) return;
    const pair = `${origin}\u0000${permission}`;
    const fresh = !this.permissionPairs.has(pair);
    if (fresh && this.permissionPairs.size >= MAX_PERMISSION_PAIRS) return;
    this.permissionPairs.add(pair);
    const onTab = this.tabPermissions.get(id) ?? new Set();
    onTab.add(pair);
    this.tabPermissions.set(id, onTab);
    const grantable = GRANTABLE_PERMISSIONS.includes(permission);
    if (fresh)
      this.core.noteTo(
        o.owner,
        `The page asked for ${permission} permission, which was denied.${grantable ? " The user can allow it from the browser panel." : ""} Call browser_permissions to grant a supported permission and repeat the page action.`,
      );
    this.core.emit({ type: "permission", origin, permission, grantable, root: o.root });
  }

  /**
   * Grants a permission the person allowed in the panel, for the daemon's life (never written to
   * the profile): only grantable ones, only for a pair recorded on a tab of the viewer's tree.
   * The grant lands before the tree's next agent request ({@link permissionGates}): a hand back
   * right after the click must not let the agent's retry reach the page while it is still denied.
   * A grant that does not settle (a frozen tab, a crash) stops holding the tree back once the tab
   * closes or crashes, the browser goes, or after {@link ACTION_TIMEOUT_MS}; it counts as failed.
   */
  grantPermission(root: string, origin: unknown, permission: unknown): Promise<boolean> {
    if (typeof origin !== "string" || typeof permission !== "string") return Promise.resolve(false);
    if (!(GRANTABLE_PERMISSIONS as readonly string[]).includes(permission))
      return Promise.resolve(false);
    const pair = `${origin}\u0000${permission}`;
    const tab = [...this.tabPermissions].find(
      ([id, pairs]) => pairs.has(pair) && this.core.owners.get(id)?.root === root,
    );
    const page = this.core.pageById(tab?.[0]);
    if (page === undefined) return Promise.resolve(false);
    const grant = async (): Promise<boolean> => {
      try {
        const cdp = await this.core.ctx.newCDPSession(page);
        try {
          await this.setSitePermission(cdp, origin, permission as BrowserPermission, true);
        } finally {
          await cdp.detach().catch(() => undefined);
        }
        return true;
      } catch {
        return false;
      }
    };
    // set synchronously, before the viewer handles its next message (the hand back)
    const before = this.permissionGates.get(root) ?? Promise.resolve();
    const granted = before.then(() => this.untilPageGone(page, grant(), false, ACTION_TIMEOUT_MS));
    const gate = granted.then(() => undefined);
    this.permissionGates.set(root, gate);
    void gate.then(() => {
      if (this.permissionGates.get(root) === gate) this.permissionGates.delete(root);
    });
    return granted;
  }

  /**
   * `value`, or `fallback` once the page closes or crashes (the browser going closes it too) or
   * after `ms` (never rejects).
   */
  private async untilPageGone<T>(
    page: Page,
    value: Promise<T>,
    fallback: T,
    ms: number,
  ): Promise<T> {
    let timer: unknown;
    let onGone = () => {};
    try {
      return await Promise.race([
        value.catch(() => fallback),
        new Promise<T>((r) => {
          onGone = () => r(fallback);
          if (page.isClosed()) onGone();
          page.once("close", onGone);
          page.once("crash", onGone);
          timer = this.core.clock.schedule(onGone, ms);
        }),
      ]);
    } finally {
      page.off("close", onGone);
      page.off("crash", onGone);
      this.core.clock.cancel(timer);
    }
  }

  private async setSitePermission(
    cdp: CDPSession,
    origin: string,
    permission: BrowserPermission,
    allow: boolean,
    verify?: () => Promise<void>,
    grant?: SiteGrantLease,
  ): Promise<void> {
    const browser = this.core.ctx.browser();
    if (browser === null)
      throw new Error(
        "The browser's permission session is unavailable; retry after reopening the browser.",
      );
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    this.permissionSession ??= browser.newBrowserCDPSession();
    const permissions = await this.permissionSession;
    await verify?.();
    grant?.verify();
    await permissions.send("Browser.setPermission", {
      origin,
      ...(targetInfo.browserContextId === undefined
        ? {}
        : { browserContextId: targetInfo.browserContextId }),
      permission: { name: permission },
      setting: allow ? "granted" : "denied",
    });
    const grants = this.permissionGrants.get(origin) ?? new Set<BrowserPermission>();
    if (allow) grants.add(permission);
    else grants.delete(permission);
    if (grants.size > 0) this.permissionGrants.set(origin, grants);
    else this.permissionGrants.delete(origin);
  }

  async permissionsOp(
    page: Page,
    req: PermissionsRequest,
    register: RegisterSiteGrant,
  ): Promise<string> {
    const { action, list, nextLocation } = validatePermissionsInput(req);
    const conv = req.conversationId;
    const cdp = await this.core.ctx.newCDPSession(page);
    let grant: SiteGrantLease | undefined;
    try {
      const active = await activeSiteDocument(cdp);
      const { selected, onActive } = resolvePermissionTarget(req, list, action, active.origin);
      grant = this.authorizePermissionGrant(req, action, list, selected, nextLocation, register);
      const verifyActive = onActive ? active.verify : undefined;
      await verifyActive?.();
      grant?.verify();
      if (req.geolocation !== undefined) {
        await this.applyGeolocationChange(conv, nextLocation, verifyActive, grant);
      }
      if (selected !== undefined && action !== "list") {
        for (const permission of new Set(list)) {
          await this.setSitePermission(
            cdp,
            selected.origin,
            permission,
            action === "grant",
            verifyActive,
            grant,
          );
        }
      }
      const grants =
        selected === undefined ? [] : [...(this.permissionGrants.get(selected.origin) ?? [])];
      return formatPermissionsSummary(
        grant?.note,
        selected,
        grants,
        this.viewport.savedGeolocation(conv),
      );
    } finally {
      await cdp.detach().catch(() => undefined);
      grant?.verify();
    }
  }

  private authorizePermissionGrant(
    req: PermissionsRequest,
    action: "list" | "grant" | "revoke",
    list: readonly BrowserPermission[],
    selected: URL | undefined,
    nextLocation: GeolocationOverride | undefined,
    register: RegisterSiteGrant,
  ): SiteGrantLease | undefined {
    const clipboardGrant = action === "grant" && list.includes("clipboard-read");
    if (!clipboardGrant && req.siteAccess !== undefined) throw new SiteAccessRefusal();
    if (!clipboardGrant) return undefined;
    const summary = `Grant: ${[...new Set(list)].sort().join(", ")}${req.geolocation === undefined ? "" : `\nLocation: ${JSON.stringify(nextLocation ?? null)}`}`;
    return requireSiteAccess(req, selected, "permission-grant", summary, register);
  }

  private async applyGeolocationChange(
    conv: string,
    next: GeolocationOverride | undefined,
    verifyActive: (() => Promise<void>) | undefined,
    grant: SiteGrantLease | undefined,
  ): Promise<void> {
    await this.viewport.queueProfileChange(async () => {
      await verifyActive?.();
      grant?.verify();
      this.viewport.setSavedGeolocation(conv, next);
      await Promise.all(
        this.core.tabsOf(conv).map((id) => this.viewport.applyViewport(this.core.tabById(id))),
      );
      this.core.emit({ type: "state" });
    });
  }
}
