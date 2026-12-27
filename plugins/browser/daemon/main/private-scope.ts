// Isolated per-conversation browser context backed by a private proxy binding.

import { randomUUID } from "node:crypto";
import type { ServiceNetworkBinding } from "@capybara-hq/plugin-sdk";
import type { BrowserContext } from "playwright-core";
import { BrowserSession } from "../actions.js";
import type { LaunchHooks, LaunchPlan } from "../chromium.js";
import { type Clock, DaemonState } from "../state.js";
import { failReply, type PrivateScope } from "./types.js";

export interface PrivateScopeDeps {
  plan: LaunchPlan;
  clock: Clock;
  launch: (plan: LaunchPlan, hooks?: LaunchHooks) => Promise<BrowserContext>;
  navigationTimeoutMs: number | undefined;
  sharedState: DaemonState;
  disconnect: (conversationId: string) => void;
  forgetBinding: (binding: ServiceNetworkBinding) => void;
}

function buildIsolatedPlan(plan: LaunchPlan, proxy: ServiceNetworkBinding["proxy"]): LaunchPlan {
  // An empty Playwright profile creates a fresh temporary directory. No shared
  // cookies, saved tabs, loopback grants or inherited proxy bypass list.
  return {
    ...plan,
    profileDir: "",
    proxy: undefined,
    proxyAuth: proxy,
    args: [...plan.args.filter((arg) => !arg.startsWith("--proxy-")), "--disable-quic"],
    env: {
      ...plan.env,
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      NO_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      all_proxy: "",
      no_proxy: "",
    },
  };
}

function proxyUrlWithCredentials(proxy: ServiceNetworkBinding["proxy"]): string {
  const url = new URL(proxy.server);
  url.username = proxy.username;
  url.password = proxy.password;
  return url.href;
}

class PrivateBrowserScope implements PrivateScope {
  readonly binding: ServiceNetworkBinding;
  readonly state: DaemonState;
  // The root is only for cleanup. It cannot select a context or a tab.
  deletionRoot: string | undefined = undefined;

  private session: BrowserSession | undefined;
  private ctx: BrowserContext | undefined;
  private starting: Promise<BrowserSession> | undefined;
  private closed = false;
  private ports = new Set<number>();

  constructor(
    binding: ServiceNetworkBinding,
    private readonly deps: PrivateScopeDeps,
  ) {
    this.binding = binding;
    this.state = new DaemonState({
      clock: deps.clock,
      // PrivateContexts enforces the kernel deadline independently of parks.
      onIdle: () => {},
      onConversationIdle: () => {},
    });
  }

  get live(): BrowserSession | undefined {
    return this.session;
  }

  // This tab gate can only restrict the device proxy's independently
  // authenticated, expiring port grants.
  updatePorts(next: number[]): void {
    const changed = this.ports.size !== next.length || next.some((p) => !this.ports.has(p));
    this.ports = new Set(next);
    if (changed) this.session?.loopbackPortsChanged(this.binding.conversationId);
  }

  browser = (): Promise<BrowserSession> => {
    if (this.closed) return Promise.reject(new Error("Private browser retired"));
    if (!this.starting) {
      this.deps.sharedState.requestStarted();
      this.starting = this.start();
      void this.starting.catch(() => {
        if (!this.closed) this.deps.forgetBinding(this.binding);
      });
    }
    return this.starting;
  };

  browserFor = () => this.browser().catch(() => failReply("Private browser unavailable."));

  async close(): Promise<void> {
    this.closed = true;
    this.state.dispose();
    if (this.starting) this.deps.sharedState.requestEnded();
    if (!this.ctx) await this.starting?.catch(() => undefined);
    if (this.session) await this.session.close();
    else await this.ctx?.close();
  }

  private async start(): Promise<BrowserSession> {
    const { proxy, conversationId } = this.binding;
    const ctx = await this.deps.launch(buildIsolatedPlan(this.deps.plan, proxy));
    this.ctx = ctx;
    ctx.on("close", () => this.onContextClosed(conversationId));
    if (this.closed) throw new Error("Private browser retired");
    const session = new BrowserSession(ctx, {
      tabPrefix: `p${randomUUID()}-`,
      canShare: () => false,
      loopbackPorts: (root) => (root === conversationId ? this.ports : undefined),
      proxy: proxyUrlWithCredentials(proxy),
      clock: this.deps.clock,
      usage: this.state,
      parks: this.state,
      singleProcess: this.deps.plan.build === "chromium-headless-shell",
      downloadsTmp: this.deps.plan.downloadsTmp,
      ...(this.deps.navigationTimeoutMs === undefined
        ? {}
        : { navigationTimeoutMs: this.deps.navigationTimeoutMs }),
    });
    this.session = session;
    await session.ready;
    if (this.closed) throw new Error("Private browser retired");
    this.state.onChange(() => {
      if (this.state.control === "agent") void session.setProfile().catch(() => undefined);
    });
    return session;
  }

  private onContextClosed(conversationId: string): void {
    if (this.closed) return;
    this.closed = true;
    this.deps.disconnect(conversationId);
    this.deps.forgetBinding(this.binding);
  }
}

export function createPrivateScope(
  binding: ServiceNetworkBinding,
  deps: PrivateScopeDeps,
): PrivateScope {
  return new PrivateBrowserScope(binding, deps);
}
