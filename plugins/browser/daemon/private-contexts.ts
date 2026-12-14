import { createHash } from "node:crypto";
import {
  SERVICE_NETWORK_MAX_LEASE_MS,
  type ServiceNetworkBinding,
  type ServiceNetworkEnvelope,
} from "@capybara-hq/plugin-sdk";
import type { Clock } from "./state.js";

interface Context {
  binding: ServiceNetworkBinding;
  deletionRoot?: string | undefined;
  close(): Promise<void>;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function invalid(): never {
  throw new Error("Browser network scope unavailable");
}

// The device supervisor authenticates the enrollment and persists the high-water mark.
// The daemon has no restore path. Only a fresh first-frame control can install a binding.
export class PrivateContexts<T extends Context> {
  private active = new Map<string, T>();
  private retiring = new Set<Promise<void>>();
  private blocked = new Set<string>();
  private watermark?: { epoch: string; revision: number; digest: string };
  private timer: unknown;
  private lease?: {
    expiresAt: number;
    deadline: number;
  };
  private lost = false;

  constructor(
    private clock: Clock,
    private make: (binding: ServiceNetworkBinding) => T,
    private disconnect: (conversationId: string) => void,
  ) {}

  private remaining() {
    const lease = this.lease;
    return lease
      ? Math.min(lease.expiresAt - this.clock.now(), lease.deadline - performance.now())
      : 0;
  }

  private expire = () => {
    if (!this.lease || this.lost) return;
    const ms = this.remaining();
    if (ms > 0) {
      this.timer = this.clock.schedule(this.expire, ms);
      return;
    }
    this.lost = true;
    for (const scope of this.active.values()) this.detach(scope);
    this.active.clear();
    this.blocked.clear();
  };

  get(id: string) {
    if (this.blocked.has(id)) invalid();
    if (this.active.has(id) && !(this.remaining() > 0)) {
      this.expire();
      invalid();
    }
    return this.active.get(id);
  }

  values() {
    return this.active.values();
  }

  // The supervisor closes the affected proxies and tunnels before sending the
  // control. Remove access and disconnect viewers synchronously. Chromium may
  // still be launching, so drain its shutdown separately from the receipt.
  private detach(scope: T) {
    const id = scope.binding.conversationId;
    this.active.delete(id);
    this.disconnect(id);
    const final = scope.close().catch(() => undefined);
    this.retiring.add(final);
    void final.then(() => this.retiring.delete(final));
  }

  // Publication has no await point. Only changed conversations lose their
  // sessions. Unrelated requests continue using their original target.
  async apply(input: ServiceNetworkEnvelope) {
    const { epoch, revision, expiresAt, scopes } = input;
    const budget = expiresAt - this.clock.now();
    if (
      input.service !== "browser.browser" ||
      !(budget > 0 && budget <= SERVICE_NETWORK_MAX_LEASE_MS)
    )
      invalid();
    const deadline = performance.now() + budget;
    const previous = this.watermark;
    const live = previous?.epoch === epoch && !this.lost && this.remaining() > 0;
    const hash = digest(input);
    if (previous?.epoch === epoch && revision <= previous.revision) {
      if (!live || revision !== previous.revision || previous.digest !== hash) invalid();
      return;
    }
    this.watermark = { epoch, revision, digest: "" };
    const keep = new Set<string>();
    for (const binding of scopes) {
      const old = this.active.get(binding.conversationId);
      if (live && old && digest(old.binding) === digest(binding)) keep.add(binding.conversationId);
    }
    for (const [id, scope] of this.active) if (!keep.has(id)) this.detach(scope);
    const additions = scopes.filter((b) => !keep.has(b.conversationId));
    this.blocked = new Set(additions.map((b) => b.conversationId));
    try {
      for (const binding of additions) {
        this.disconnect(binding.conversationId);
        this.active.set(binding.conversationId, this.make(binding));
      }
    } catch {
      for (const id of this.blocked) {
        const scope = this.active.get(id);
        if (scope) this.detach(scope);
      }
      // The prior timer still protects unaffected sessions. Never renew a
      // partial replacement or acknowledge a retry of the failed revision.
      invalid();
    }
    this.blocked.clear();
    if (this.timer !== undefined) this.clock.cancel(this.timer);
    this.lease = { expiresAt, deadline };
    this.watermark.digest = hash;
    this.lost = false;
    this.expire();
    if (this.lost) invalid();
  }

  async forget(matches: (scope: T) => boolean) {
    for (const scope of this.active.values()) {
      if (!matches(scope)) continue;
      if (this.watermark) this.watermark.digest = "";
      this.detach(scope);
    }
  }

  idle(binding: ServiceNetworkBinding) {
    const id = binding.conversationId;
    const old = this.active.get(id);
    if (!old || old.binding !== binding) return;
    this.detach(old);
    try {
      const fresh = this.make(binding);
      fresh.deletionRoot = old.deletionRoot;
      this.active.set(id, fresh);
    } catch {
      this.blocked.add(id);
      if (this.watermark) this.watermark.digest = "";
    }
  }

  async close() {
    if (this.timer !== undefined) this.clock.cancel(this.timer);
    this.lost = true;
    for (const scope of this.active.values()) this.detach(scope);
    await Promise.all(this.retiring);
  }
}
