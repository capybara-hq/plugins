// Device proxy probing, blocked-host reporting, loopback grant routing and network verdicts.

import { request as httpRequest } from "node:http";
import { sandboxProxyRefusalLayer } from "@capybara-hq/plugin-sdk";
import type { Frame, Page, Request, Route } from "playwright-core";
import { loopbackGrantHostOf } from "../loopback.js";
import type { BlockedHost } from "../protocol.js";
import type { SessionCore } from "./core.js";
import { hostOf, hostPort, type TabOwner } from "./types.js";

/** The most local ports one probe note names. */
const PROBE_NOTE_MAX = 10;

const PROXY_PROBE_TIMEOUT_MS = 5_000;

export const PROXY_FAILURE_RE = /ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED/;

/** Connection-level net errors (not the page's content): the device proxy is asked about them. */
export const NETWORK_ERROR_RE =
  /^ERR_(TIMED_OUT|CONNECTION_[A-Z_]+|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|ADDRESS_UNREACHABLE|EMPTY_RESPONSE|NETWORK_[A-Z_]+|SOCKET_NOT_CONNECTED)$/;

/** What Chromium's common net errors of a navigation mean (the rest are named only). */
// capybara:allow-module-state read-only constant (device service process, not the kernel)
export const NET_ERROR_MEANINGS: Record<string, string> = {
  ERR_NAME_NOT_RESOLVED: "the host name does not resolve",
  ERR_CONNECTION_REFUSED: "the host refused the connection",
  ERR_CONNECTION_RESET: "the connection was reset",
  ERR_CONNECTION_CLOSED: "the host closed the connection without an answer",
  ERR_CONNECTION_TIMED_OUT: "the host did not answer the connection",
  ERR_ADDRESS_UNREACHABLE: "the host's address is unreachable",
  ERR_INTERNET_DISCONNECTED: "the device has no network connection",
  ERR_EMPTY_RESPONSE: "the server sent an empty answer",
  ERR_SSL_PROTOCOL_ERROR: "the secure connection failed",
  ERR_CERT_AUTHORITY_INVALID: "the site's certificate is not trusted",
  ERR_CERT_COMMON_NAME_INVALID: "the site's certificate is for another name",
  ERR_CERT_DATE_INVALID: "the site's certificate has expired or is not yet valid",
  ERR_TOO_MANY_REDIRECTS: "the page redirects in a loop",
};

/**
 * A refused host as the reply carries it: an `address` refusal of a host that canonicalizes to a
 * loopback grant host (`localhost.`, `127.1` included) is `loopback`, named by that grant host.
 */
export function blockedHost(host: string, port: number, layer: BlockedHost["layer"]): BlockedHost {
  const grant = layer === "address" ? loopbackGrantHostOf(host) : undefined;
  return grant !== undefined
    ? { host: grant, port, layer, class: "loopback" }
    : { host, port, layer };
}

/**
 * The note for local ports that pages not on the device requested as subresources (a port scan,
 * an embedded widget): they are not offered for approval, the reply says so once.
 */
export function probeNote(probes: ReadonlyMap<string, string>): string {
  const ports = [...probes.keys()];
  const shown = ports.slice(0, PROBE_NOTE_MAX).join(", ");
  const more = ports.length > PROBE_NOTE_MAX ? ` and ${ports.length - PROBE_NOTE_MAX} more` : "";
  const from = [...new Set(probes.values())]
    .filter((h) => h !== "")
    .slice(0, 3)
    .join(", ");
  const by = from === "" ? "a page" : `the page on ${from}`;
  return `${shown}${more}: local ${ports.length === 1 ? "port" : "ports"} on the device requested by ${by}, refused. A local port is offered for approval only when the browser navigates to it or a page on the device itself requests it.`;
}

/**
 * The message of a request that failed on refused hosts: the device's settings block the
 * `device` ones; the `address` ones resolve to private or local addresses, closed to the browser;
 * a `loopback` one is a local port the conversation can be granted.
 */
export function blockedMessage(blocked: readonly BlockedHost[]): string {
  const unique = (hosts: string[]) => [...new Set(hosts)];
  const device = unique(blocked.filter((b) => b.layer === "device").map((b) => b.host));
  const address = unique(
    blocked.filter((b) => b.layer === "address" && b.class !== "loopback").map((b) => b.host),
  );
  const loopback = unique(
    blocked.filter((b) => b.class === "loopback").map((b) => hostPort(b.host, b.port)),
  );
  return [
    ...(device.length > 0 ? [`The device's network settings block ${device.join(", ")}.`] : []),
    ...(address.length > 0
      ? [
          `${address.join(", ")} ${address.length === 1 ? "resolves" : "resolve"} to a private or local address on the device, which the browser never reaches from the sandbox.`,
        ]
      : []),
    ...(loopback.length > 0
      ? [
          `${loopback.join(", ")} ${loopback.length === 1 ? "is a local port" : "are local ports"} on the device, which the browser reaches only after the port is approved for this conversation.`,
        ]
      : []),
  ].join(" ");
}

/**
 * What the device's proxy answers a CONNECT to a host: `refused` (403: the device's network rules
 * refuse it), `unreachable` (another refusal of the tunnel, such as 502: the proxy could not
 * connect), `connected` (the tunnel opened), `no_answer` (nothing within the probe's time),
 * `proxy_down` (the connection to the proxy itself could not be made: the device's network is not
 * up) or `unknown` (anything else).
 */
export type ProxyVerdict =
  | "refused"
  | "unreachable"
  | "connected"
  | "no_answer"
  | "proxy_down"
  | "unknown";

/** Socket errors that say the proxy itself cannot be reached (never the destination). */
// capybara:allow-module-state read-only constant (device service process, not the kernel)
const PROXY_DOWN_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * What the proxy answered a CONNECT probe: its {@link ProxyVerdict} and the status phrase of its
 * answer (for a refusal, the sandbox proxy puts its reason there: "resolved to a private address",
 * "host is not on the allow list").
 */
export interface ProxyAnswer {
  verdict: ProxyVerdict;
  reason: string;
  status?: number | undefined;
}

function proxyStatusVerdict(statusCode: number | undefined): ProxyVerdict {
  if (statusCode === 403) return "refused";
  if (statusCode === 200) return "connected";
  return "unreachable";
}

/**
 * Asks the proxy whether it refuses `host` (a CONNECT that answers 403: Chromium reports every
 * failed tunnel alike, and an origin's own 403 looks like the proxy's), and for which layer:
 * `address` when the proxy's reason says the destination's address is closed
 * (`sandboxProxyRefusalLayer`), else `device`; null when it does not refuse it.
 */
export async function proxyRefusal(
  proxy: string,
  host: string,
  port: number,
): Promise<BlockedHost["layer"] | null> {
  const answer = await probeProxy(proxy, host, port);
  if (answer.verdict !== "refused") return null;
  return refusalLayer(answer.reason);
}

/** The layer of a proxy refusal from its reason: only a closed address is not the device's. */
export function refusalLayer(reason: string): BlockedHost["layer"] {
  return sandboxProxyRefusalLayer(reason) === "address" ? "address" : "device";
}

/** Opens (and at once closes) a tunnel to `host:port` through the proxy: its {@link ProxyAnswer}. */
export function probeProxy(proxy: string, host: string, port: number): Promise<ProxyAnswer> {
  return new Promise((resolve) => {
    let url: URL;
    try {
      url = new URL(proxy.includes("://") ? proxy : `http://${proxy}`);
    } catch {
      resolve({ verdict: "unknown", reason: "" });
      return;
    }
    const headers: Record<string, string> = { host: `${host}:${port}` };
    if (url.username !== "") {
      const cred = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      headers["proxy-authorization"] = `Basic ${Buffer.from(cred).toString("base64")}`;
    }
    const req = httpRequest({
      host: url.hostname,
      port: Number(url.port || 80),
      method: "CONNECT",
      path: `${host}:${port}`,
      headers,
      timeout: PROXY_PROBE_TIMEOUT_MS,
    });
    const answer = (res: {
      statusCode?: number | undefined;
      statusMessage?: string | undefined;
    }): ProxyAnswer => ({
      verdict: proxyStatusVerdict(res.statusCode),
      reason: res.statusMessage ?? "",
      status: res.statusCode,
    });
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve(answer(res));
    });
    req.on("response", (res) => {
      res.resume();
      resolve(answer(res));
    });
    req.on("timeout", () => {
      resolve({ verdict: "no_answer", reason: "" });
      req.destroy();
    });
    // down only when the connection to the proxy never came about: a reset after it connected
    // (a proxy dropping the client when its upstream fails) says nothing about the proxy itself
    let connected = false;
    req.on("socket", (sock) => {
      if (sock.connecting) sock.once("connect", () => (connected = true));
      else connected = true;
    });
    req.on("error", (e: NodeJS.ErrnoException) =>
      resolve({
        verdict: !connected && PROXY_DOWN_CODES.has(e.code ?? "") ? "proxy_down" : "unknown",
        reason: "",
      }),
    );
    req.end();
  });
}

/** The sentence for a proxy's {@link ProxyAnswer} ("" when it says nothing). */
export function verdictText(
  answer: ProxyAnswer,
  host: string,
  port: number,
  timedOut: boolean,
): string {
  switch (answer.verdict) {
    case "proxy_down":
      // the device's own network, not the address: nothing loads until it is back
      return "the device's network proxy is not reachable, so no page loads on the device right now; this is not a problem of the address.";
    case "unreachable":
      return `the device's network could not connect to ${host}:${port} (the name did not resolve, or the host refused or did not answer the connection).`;
    case "no_answer":
      return `the device's network got no answer from ${host}:${port}.`;
    case "connected":
      return timedOut
        ? `${host} accepted the connection through the device's network but sent no page in that time.`
        : `the device's network connects to ${host}:${port}, but the connection failed.`;
    case "refused":
      // checkBlocked reports it (a navigation that timed out is refused only if the rules changed)
      return refusalLayer(answer.reason) === "address"
        ? `${host} resolves to a private or local address on the device, which the browser never reaches from the sandbox.`
        : `the device's network settings block ${host}.`;
    default:
      return "";
  }
}

function loopbackNote(host: string): { ask: boolean; origin?: string } {
  return { ask: false, ...(host === "" ? {} : { origin: host }) };
}

function firstRedirectOf(r: Request): Request {
  let first = r;
  for (let f = r.redirectedFrom(); f !== null; f = f.redirectedFrom()) first = f;
  return first;
}

function checkLoopbackFrameChain(
  frame: Frame,
  redirected: boolean,
): { ask: boolean; origin?: string } {
  let origin = "";
  for (let f: Frame | null = frame; f !== null; f = f.parentFrame()) {
    const url = f.url();
    // only a frame with no document of its own takes its parent's; a data:, blob: or other
    // address without a host is not on loopback
    if (url === "" || url === "about:blank" || url === "about:srcdoc") continue;
    const host = hostOf(url);
    if (host === "") return loopbackNote(origin);
    if (origin === "") origin = host;
    if (loopbackGrantHostOf(host) === undefined) return loopbackNote(origin);
  }
  // a redirect never asks (its chain may start anywhere); a frame tree with no address neither
  return redirected || origin === "" ? loopbackNote(origin) : { ask: true, origin };
}

/** Handles proxy refusal probes, blocked host attribution and per-tab loopback routing. */
export class ProxyGuard {
  private readonly probes = new Map<string, Promise<boolean>>();

  constructor(private readonly core: SessionCore) {}

  /**
   * The per-tab loopback check ({@link onLoopbackRoute}), for the session's lifetime: only behind
   * the device's proxy, the only way a loopback port opens to the browser (without one, the
   * provider confines nothing through the browser's network and there is no grant to check).
   */
  async installLoopbackRoute(): Promise<void> {
    if (this.core.proxy === undefined) return;
    // no catch: a session without its per-tab check would open every granted port to every tree,
    // so a failed install fails the session's start (fail closed)
    await this.core.ctx.route(
      (u) => loopbackGrantHostOf(u.hostname) !== undefined,
      this.onLoopbackRoute,
    );
  }

  /**
   * The page a viewer opens once the refused host is allowed: the navigation's target for a
   * main-frame navigation, else the page that loaded the refused resource.
   */
  pageToOpen(page: Page, r: Request): string {
    return r.isNavigationRequest() && r.frame() === page.mainFrame() ? r.url() : page.url();
  }

  /**
   * Whether a refused local port is offered for approval (an ask), and the host of the document
   * that asked. Only two things ask:
   *
   * - the daemon's own main-frame navigation to exactly the address it recorded, not redirected:
   *   the navigate op or the person's address bar (the goto's target), a reload (the page's own
   *   address when the reload began). Back and forward never ask;
   * - a subresource or subframe request whose frames are all on the device's loopback, from the
   *   requesting frame up to the main frame (an empty, `about:blank` or `about:srcdoc` frame takes
   *   its parent's; any other address without a host, such as data: or blob:, is not loopback).
   *   `origin`: the requesting frame's host.
   *
   * Everything else is only noted, with the page's host: popups, `location`, form and meta-refresh
   * navigations of any page, every redirect, a link the agent clicks. `own`: the caller's verdict
   * for the daemon's own navigation once it ended (its failure, its 403 page). Synchronous: called
   * when the request is seen, before the page moves on.
   */
  loopbackAsk(
    page: Page,
    r: Request | undefined,
    rawUrl: string,
    own?: boolean,
  ): { ask: boolean; origin?: string } {
    if (own === true) return { ask: true };
    if (r === undefined) {
      return own === false ? { ask: false } : { ask: this.core.isOwnNav(page, rawUrl) };
    }
    let frame: Frame;
    try {
      frame = r.frame();
    } catch {
      return { ask: false };
    }
    const first = firstRedirectOf(r);
    const redirected = first !== r;
    if (r.isNavigationRequest() && frame === page.mainFrame()) {
      if (own === undefined && !redirected && this.core.isOwnNav(page, rawUrl))
        return { ask: true };
      // the note names the redirecting site, or the page the navigation left
      return loopbackNote(hostOf(redirected ? first.url() : page.url()));
    }
    return checkLoopbackFrameChain(frame, redirected);
  }

  /**
   * Probes the proxy for the URL's host and reports it when refused; the viewers' `blocked`
   * message carries `pageUrl` (default: the URL itself), the page to open once allowed. `r`: the
   * refused request (absent: the daemon's own main-frame navigation).
   */
  checkBlocked(
    page: Page,
    rawUrl: string,
    pageUrl?: string,
    r?: Request,
    own?: boolean,
  ): Promise<boolean> {
    const proxy = this.core.proxy;
    // the page's owner gets the refused host (its reply's blockedHosts, its tree's viewers)
    const owner = this.core.ownerOfPage(page);
    if (proxy === undefined) return Promise.resolve(false);
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return Promise.resolve(false);
    }
    const host = url.hostname;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const key = `${owner?.owner ?? ""}\u0000${hostPort(host, port)}`;
    let probe = this.probes.get(key);
    if (probe === undefined) {
      // judged now, while the page still shows the document that asked
      const loopback = this.loopbackAsk(page, r, url.href, own);
      probe = proxyRefusal(proxy, host, port).then((layer) => {
        this.probes.delete(key);
        if (layer !== null && owner !== undefined)
          this.recordBlocked(owner, blockedHost(host, port, layer), pageUrl ?? url.href, loopback);
        return layer !== null;
      });
      this.probes.set(key, probe);
    }
    for (const c of this.core.collectors) if (c.conv === owner?.owner) c.pending.push(probe);
    return probe.then((refused) => {
      if (refused && r !== undefined) {
        this.core.logs.get(page)?.blocked(r);
        if (r.isNavigationRequest() && !this.core.refusedPages.has(page)) {
          this.core.refusedPages.add(page);
          this.core.sharingChanged();
        }
      }
      return refused;
    });
  }

  /**
   * Records a refused host for its page's owner (its requests' replies) and tells the owner's
   * tree's viewers when they can do something about it: the device's settings can allow a
   * `device` host, the conversation can be granted a `loopback` port; any other closed address
   * stays closed whatever the device's list says.
   */
  recordBlocked(
    owner: TabOwner,
    b: BlockedHost,
    pageUrl: string,
    loopback: { ask: boolean; origin?: string } = { ask: true },
  ): void {
    // a local port a page elsewhere requested is never an ask: the reply only notes it
    if (b.class === "loopback" && !loopback.ask) {
      const key = hostPort(b.host, b.port);
      let collected = false;
      for (const c of this.core.collectors)
        if (c.conv === owner.owner) {
          c.probes.set(key, loopback.origin ?? "");
          collected = true;
        }
      // none of the owner's requests in flight (a popup opened after its reply): its next reply
      if (!collected)
        this.core.noteTo(owner.owner, probeNote(new Map([[key, loopback.origin ?? ""]])));
      return;
    }
    for (const c of this.core.collectors)
      if (c.conv === owner.owner) c.blocked.set(hostPort(b.host, b.port), b);
    if (b.layer === "device")
      this.core.emit({ type: "blocked", host: b.host, url: pageUrl, root: owner.root });
    else if (b.class === "loopback")
      this.core.emit({
        type: "blocked",
        host: b.host,
        url: pageUrl,
        root: owner.root,
        port: b.port,
        kind: "loopback",
        ...(loopback.origin === undefined || loopback.origin === ""
          ? {}
          : { origin: loopback.origin }),
      });
  }

  /**
   * What the device's proxy answers for the URL's host, and as a sentence (undefined without a
   * proxy). `timedOut`: the navigation got no page in time.
   */
  async networkVerdict(
    rawUrl: string,
    timedOut = false,
  ): Promise<{ kind: ProxyVerdict; text: string } | undefined> {
    if (this.core.proxy === undefined) return undefined;
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return undefined;
    }
    const host = url.hostname;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const answer = await probeProxy(this.core.proxy, host, port);
    return { kind: answer.verdict, text: verdictText(answer, host, port, timedOut) };
  }

  /** Checks whether a granted local port's listener is unreachable (proxy 502). */
  async checkLocalConnection(id: string, r: Request, isLatest: () => boolean): Promise<void> {
    if (this.core.proxy === undefined || !isLatest()) return;
    const url = new URL(r.url());
    const host = loopbackGrantHostOf(url.hostname);
    if (host === undefined || (url.protocol !== "http:" && url.protocol !== "https:")) return;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const owner = this.core.owners.get(id);
    if (owner === undefined || !this.core.loopbackPorts(owner.root)?.has(port)) return;
    // An app can return the same HTTP 502 as the proxy. CONNECT only tests the listener;
    // it never sends an HTTP request to the app.
    const answer = await probeProxy(this.core.proxy, host, port);
    if (
      answer.status !== 502 ||
      !isLatest() ||
      this.core.owners.get(id)?.root !== owner.root ||
      !this.core.loopbackPorts(owner.root)?.has(port)
    )
      return;
    this.core.unreachableLocalPorts.set(id, port);
    this.core.emit({ type: "state" });
  }

  /**
   * The per-tab loopback check (a route on every request whose host canonicalizes, as the proxy
   * does, to `localhost`, `127.0.0.1` or `[::1]`): the device's proxy opens a granted port to every
   * tab of the device, so a request goes on only when its page's owner's root holds the port;
   * anything else (another tree's tab, an unowned page, a service worker) is aborted and recorded
   * as a refused loopback port for that owner.
   *
   * Soft split, not a boundary: the per-tree check covers what Playwright routes. It does not see
   * WebSockets, nor a redirect hop (a route sees only a chain's first URL), so a page of another
   * tree of the same owner can still reach a port the device opened through either. The device
   * boundary is the proxy's: only ports granted to some conversation of the device's owner open.
   */
  private readonly onLoopbackRoute = async (route: Route): Promise<void> => {
    const r = route.request();
    // no page: a service worker's request, or a popup's first navigation before Playwright has
    // its page (frame() throws): no tree to attribute it to, refused without an ask or a note
    let page: Page | undefined;
    try {
      page = r.serviceWorker() === null ? r.frame().page() : undefined;
    } catch {
      page = undefined;
    }
    // judged first, while the page still shows the document that asked
    const ask = page === undefined ? { ask: false } : this.loopbackAsk(page, r, r.url());
    let owner = this.core.ownerOfPage(page);
    // a popup's first request comes before its opener's owner takes it
    if (owner === undefined && page !== undefined)
      owner = this.core.ownerOfPage(await page.opener().catch(() => null));
    let url: URL;
    try {
      url = new URL(r.url());
    } catch {
      await route.abort("blockedbyclient").catch(() => undefined);
      return;
    }
    const port = Number(
      url.port || (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80),
    );
    if (owner !== undefined && this.core.loopbackPorts(owner.root)?.has(port) === true) {
      await route.fallback().catch(() => undefined);
      return;
    }
    if (page !== undefined) this.core.logs.get(page)?.blocked(r);
    if (owner !== undefined && page !== undefined)
      this.recordBlocked(
        owner,
        blockedHost(url.hostname, port, "address"),
        this.pageToOpen(page, r),
        ask,
      );
    await route.abort("blockedbyclient").catch(() => undefined);
  };
}
