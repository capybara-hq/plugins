// Network host allows, loopback port grants, site-access approvals, and handoff answers.
import { isSiteAction, type SiteAccessAction } from "../../daemon/protocol.js";
import {
  DATABASE_PORTS,
  LOOPBACK_CLICK_GUARD_MS,
  LOOPBACK_STRIP_MS,
  type PanelContext,
  PENDING_NAV_MS,
  type PortGrant,
  refusalOf,
  SITE_GRANT_LABELS,
  type SiteApproval,
  type Socket,
} from "./context.js";
import type { StringKey } from "./i18n.js";

export interface GrantsHooks {
  renderChrome(): void;
  notice(key: StringKey, detail: string): void;
  takeover(): void;
}

function parsePortGrants(raw: unknown): PortGrant[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((g: unknown) => {
    const v = g as { port?: unknown; database?: unknown } | null;
    if (typeof v?.port === "number" && Number.isInteger(v.port)) {
      return [{ port: v.port, database: v.database === true }];
    }
    return [];
  });
}

function isValidSiteApproval(grant: unknown): grant is SiteApproval {
  const item = grant as Partial<SiteApproval> | null;
  return (
    typeof item?.origin === "string" &&
    item.origin.length <= 300 &&
    isSiteAction(item.action) &&
    typeof item.expiresAt === "string" &&
    Date.parse(item.expiresAt) > Date.now()
  );
}

export class PanelGrants {
  private portsReadVersion = 0;
  private loopbackTimer: ReturnType<typeof setTimeout> | undefined;
  private siteGrantsRequest: Promise<void> | undefined;
  private siteGrantsRefresh = false;
  /** The connection whose first state read the grants (read again on every new connection). */
  private portsReadOn: Socket | null = null;

  constructor(
    private readonly ctx: PanelContext,
    private readonly hooks: GrantsHooks,
  ) {}

  /** A local port as the panel names it (a database port says so). */
  private portLabel(port: number, database: boolean): string {
    return `${port}${database ? this.ctx.text("loopbackDatabase") : ""}`;
  }

  renderLoopbackStrip(): void {
    const ctx = this.ctx;
    const lb = ctx.loopback;
    ctx.$("loopback").hidden = lb === null;
    if (lb === null) {
      ctx.$("loopback-text").textContent = "";
      return;
    }
    const base =
      lb.origin === undefined
        ? ctx.text("loopbackClosed")
        : ctx.text("loopbackAsks").replace("{host}", lb.origin);
    const dbSuffix = DATABASE_PORTS.includes(lb.port) ? ctx.text("loopbackDatabase") : "";
    ctx.$("loopback-text").textContent = `${base.replace("{port}", String(lb.port))}${dbSuffix}`;
  }

  /** The conversation's open local ports, each with its remove; hidden when there is none. */
  renderPorts(): void {
    const ctx = this.ctx;
    ctx.$("ports").hidden = ctx.grants.length === 0;
    const list = ctx.$("ports-list");
    list.textContent = "";
    for (const g of ctx.grants) {
      const item = ctx.doc.createElement("span");
      item.className = "port";
      item.setAttribute("data-port", String(g.port));
      item.appendChild(ctx.doc.createTextNode(this.portLabel(g.port, g.database)));
      const remove = ctx.doc.createElement("button");
      remove.type = "button";
      remove.textContent = ctx.text("portsRemove");
      remove.addEventListener("click", () => void this.revokePort(g.port));
      item.appendChild(remove);
      list.appendChild(item);
    }
  }

  renderSiteGrants(): void {
    const ctx = this.ctx;
    ctx.$("site-grants").hidden = ctx.siteGrants.length === 0;
    const list = ctx.$("site-grants-list");
    list.textContent = "";
    for (const { origin, action, expiresAt } of ctx.siteGrants) {
      const item = ctx.doc.createElement("span");
      item.className = "site-grant";
      const time = new Date(expiresAt).toLocaleTimeString(ctx.locale, {
        hour: "2-digit",
        minute: "2-digit",
      });
      const expires = ctx.text("siteGrantExpiry").replace("{time}", time);
      const label = ctx.doc.createElement("span");
      label.textContent = `${origin} · ${ctx.text(SITE_GRANT_LABELS[action])} · ${expires}`;
      item.appendChild(label);
      const remove = ctx.doc.createElement("button");
      remove.type = "button";
      remove.textContent = ctx.text("portsRemove");
      remove.setAttribute(
        "aria-label",
        `${ctx.text("portsRemove")} ${origin} · ${ctx.text(SITE_GRANT_LABELS[action])}`,
      );
      remove.addEventListener("click", () => {
        remove.disabled = true;
        void this.revokeSiteGrant(origin, action).finally(() => {
          remove.disabled = false;
        });
      });
      item.appendChild(remove);
      list.appendChild(item);
    }
  }

  /**
   * Allows the blocked host, then opens the blocked page again ({@link reopen}).
   */
  async allowHost(): Promise<void> {
    const ctx = this.ctx;
    const host = ctx.blockedHost;
    const target = ctx.blockedUrl;
    if (host === "") return;
    try {
      const res = await ctx.doFetch("network-hosts", {
        method: "POST",
        headers: { authorization: `Bearer ${ctx.token}`, "content-type": "application/json" },
        body: JSON.stringify({ hosts: [host] }),
        credentials: "omit",
      });
      if (!res.ok) {
        this.hooks.notice("allowFailed", await refusalOf(res));
        return;
      }
    } catch {
      this.hooks.notice("allowFailed", "");
      return;
    }
    ctx.blockedHost = "";
    ctx.blockedUrl = "";
    this.hooks.renderChrome();
    this.reopen(target);
  }

  /**
   * Opens the refused page again after an allow (not a reload: a device that restarts the browser
   * for the new network comes back with a blank tab, so it is opened again on the new connection
   * too). The watch state is read-only: the agent opens the page again itself.
   */
  reopen(target: string): void {
    const ctx = this.ctx;
    if (!ctx.interactive()) return;
    if (target === "") {
      ctx.send({ t: "nav", action: "reload" });
      return;
    }
    ctx.pendingNav = { url: target, sentOn: ctx.sock, until: Date.now() + PENDING_NAV_MS };
    ctx.send({ t: "nav", url: target });
  }

  /**
   * The page an allow opens: sent once per connection (a daemon restarted by the allow comes back
   * on a new one with a blank tab), until the tab shows it or PENDING_NAV_MS pass.
   */
  reopenAllowed(activeUrl: string | undefined): void {
    const ctx = this.ctx;
    const p = ctx.pendingNav;
    if (p === null) return;
    if (activeUrl === p.url || Date.now() > p.until) {
      ctx.pendingNav = null;
      return;
    }
    if (p.sentOn !== ctx.sock && ctx.sock !== null) {
      p.sentOn = ctx.sock;
      // The person allowed it while driving: a daemon restarted by the allow starts with the
      // agent in control, so take it over again (input is dropped in the watch state).
      if (ctx.control !== "user") this.hooks.takeover();
      ctx.send({ t: "nav", url: p.url });
    }
  }

  /**
   * Shows a refused local port on the strip (naming the page that asked, for a subresource). A new
   * port restarts the click guard; the strip hides itself after a while unanswered.
   */
  showLoopback(msg: { port?: number; url: string; origin?: string }): void {
    const ctx = this.ctx;
    const port = msg.port as number;
    // A port the conversation already has open is no refusal to show (the list may be stale, so
    // the read below settles it).
    if (ctx.grants.some((g) => g.port === port)) return;
    const origin = typeof msg.origin === "string" && msg.origin !== "" ? msg.origin : undefined;
    const prev = ctx.loopback;
    const fresh = prev === null || prev.port !== port || prev.origin !== origin;
    ctx.loopback = {
      port,
      url: msg.url,
      ...(origin === undefined ? {} : { origin }),
      shownAt: fresh || prev === null ? Date.now() : prev.shownAt,
    };
    if (this.loopbackTimer !== undefined) clearTimeout(this.loopbackTimer);
    this.loopbackTimer = setTimeout(() => {
      ctx.loopback = null;
      this.hooks.renderChrome();
    }, LOOPBACK_STRIP_MS);
    // The grant may have landed after the refusal (Full access grants on its own): read the list
    // again, which drops the strip once its port is in it.
    void this.readPorts();
  }

  /** A loopback-ports request with the embed token (GET reads, POST grants or revokes). */
  private portsFetch(path: string, method: "GET" | "POST", port?: number): Promise<Response> {
    return this.ctx.doFetch(path, {
      method,
      headers: {
        authorization: `Bearer ${this.ctx.token}`,
        ...(port === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(port === undefined ? {} : { body: JSON.stringify({ port }) }),
      credentials: "omit",
    });
  }

  /** Reads the conversation's open local ports once per socket connection. */
  readPortsIfNewSocket(): void {
    if (this.portsReadOn !== this.ctx.sock) {
      this.portsReadOn = this.ctx.sock;
      void this.readPorts();
    }
  }

  /** A grant can restart the service; resolve a pending prompt before reconnecting. */
  onSocketClose(): void {
    if (this.ctx.loopback !== null) void this.readPorts();
  }

  /** Reads the conversation's open local ports; a failed read shows none. */
  async readPorts(): Promise<void> {
    const ctx = this.ctx;
    const version = ++this.portsReadVersion;
    let next: PortGrant[] = [];
    try {
      const res = await this.portsFetch("loopback-ports", "GET");
      const body = (await res.json().catch(() => ({}))) as { ports?: unknown };
      if (res.ok) next = parsePortGrants(body.ports);
    } catch {
      next = [];
    }
    // A read started before the grant notification can still finish after the fresh read.
    if (version !== this.portsReadVersion) return;
    ctx.grants = next;
    if (ctx.loopback !== null && ctx.grants.some((g) => g.port === ctx.loopback?.port)) {
      ctx.loopback = null;
      if (this.loopbackTimer !== undefined) clearTimeout(this.loopbackTimer);
      this.hooks.renderChrome();
      return;
    }
    this.renderPorts();
  }

  /**
   * Opens the refused local port for this conversation (the person's click: the kernel grants it
   * to the conversation's tree, and a pending ask of the agent for it is settled), then opens the
   * refused page again as after an allow.
   */
  async allowLoopback(): Promise<void> {
    const ctx = this.ctx;
    const refused = ctx.loopback;
    if (refused === null) return;
    // A strip that just appeared (or changed port) is not clicked yet: see LOOPBACK_CLICK_GUARD_MS.
    if (Date.now() - refused.shownAt < LOOPBACK_CLICK_GUARD_MS) return;
    try {
      const res = await this.portsFetch("loopback-ports", "POST", refused.port);
      if (!res.ok) {
        this.hooks.notice("loopbackFailed", await refusalOf(res));
        return;
      }
    } catch {
      this.hooks.notice("loopbackFailed", "");
      return;
    }
    if (ctx.loopback?.port === refused.port) {
      ctx.loopback = null;
      if (this.loopbackTimer !== undefined) clearTimeout(this.loopbackTimer);
    }
    this.hooks.renderChrome();
    void this.readPorts();
    this.reopen(refused.url);
  }

  /** Closes an open local port of the conversation again. */
  async revokePort(port: number): Promise<void> {
    try {
      const res = await this.portsFetch("loopback-ports/revoke", "POST", port);
      if (!res.ok) {
        this.hooks.notice("removeFailed", await refusalOf(res));
        return;
      }
    } catch {
      this.hooks.notice("removeFailed", "");
      return;
    }
    await this.readPorts();
  }

  private siteGrantsFetch(target?: {
    origin: string;
    action: SiteAccessAction;
  }): Promise<Response> {
    const headers = { authorization: `Bearer ${this.ctx.token}` };
    if (target === undefined) {
      return this.ctx.doFetch("site-grants", { method: "GET", headers, credentials: "omit" });
    }
    return this.ctx.doFetch("site-grants/revoke", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      credentials: "omit",
      body: JSON.stringify(target),
    });
  }

  private async fetchSiteGrantsOnce(): Promise<SiteApproval[]> {
    try {
      const response = await this.siteGrantsFetch();
      if (!response.ok) return [];
      const { grants } = (await response.json()) as { grants?: unknown };
      if (!Array.isArray(grants)) return [];
      return grants.slice(0, 20).filter(isValidSiteApproval);
    } catch {
      // A failed read shows no grants.
      return [];
    }
  }

  /** Refresh with daemon state changes, including an action resumed after approval. */
  readSiteGrants(): Promise<void> {
    this.siteGrantsRefresh = true;
    this.siteGrantsRequest ??= (async () => {
      while (this.siteGrantsRefresh) {
        this.siteGrantsRefresh = false;
        this.ctx.siteGrants = [];
        this.ctx.siteGrants = await this.fetchSiteGrantsOnce();
        this.renderSiteGrants();
      }
    })().finally(() => {
      this.siteGrantsRequest = undefined;
      if (this.siteGrantsRefresh) void this.readSiteGrants();
    });
    return this.siteGrantsRequest;
  }

  async revokeSiteGrant(origin: string, action: SiteAccessAction): Promise<void> {
    try {
      const response = await this.siteGrantsFetch({ origin, action });
      if (!response.ok) {
        this.hooks.notice("siteGrantRemoveFailed", await refusalOf(response));
        return;
      }
    } catch {
      this.hooks.notice("siteGrantRemoveFailed", "");
      return;
    }
    await this.readSiteGrants();
  }

  async answerHandoff(done: boolean): Promise<void> {
    const ctx = this.ctx;
    const h = ctx.pendingHandoff;
    if (h === null) return;
    try {
      const res = await ctx.doFetch("handoff-answer", {
        method: "POST",
        headers: { authorization: `Bearer ${ctx.token}`, "content-type": "application/json" },
        // The handoff's own conversation (a sub-agent's when it asked): the kernel looks the
        // question up by it and the callId, which is unique only within its run.
        body: JSON.stringify({ callId: h.callId, done, handoffConversationId: h.conversationId }),
        credentials: "omit",
      });
      if (res.status === 404) {
        // The question is gone (the run was cancelled or already answered): only the banner was
        // stale. Hide it here; the daemon drops its notice on the next agent request.
        if (
          ctx.pendingHandoff?.callId === h.callId &&
          ctx.pendingHandoff.conversationId === h.conversationId
        ) {
          ctx.pendingHandoff = null;
          ctx.$("handoff").hidden = true;
        }
        return;
      }
      if (!res.ok) {
        this.hooks.notice("answerFailed", await refusalOf(res));
        return;
      }
    } catch {
      this.hooks.notice("answerFailed", "");
      return;
    }
    // The daemon clears state.handoff once the answer lands; the next state hides the banner.
  }
}
