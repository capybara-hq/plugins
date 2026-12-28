import { createHash } from "node:crypto";
import {
  SERVICE_NETWORK_MAX_LEASE_MS,
  type ServiceNetworkBinding,
  type ServiceNetworkEnvelope,
} from "@capybara-hq/plugin-sdk";
import type { Clock } from "./state.js";

interface Context {
  binding: ServiceNetworkBinding;
  close(): Promise<void>;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const credentials = ({ proxy }: ServiceNetworkBinding) => digest([proxy.username, proxy.password]);
// Refuse new scopes before exhausting space for their eventual tombstones.
const maxRetired = 4096;

function invalid(): never {
  throw new Error("Browser network scope unavailable");
}

// The device supervisor authenticates the enrollment and persists the high-water mark.
// The daemon has no restore path. Only a fresh first-frame control can install a binding.
export class PrivateContexts<T extends Context> {
  private active = new Map<string, T>();
  private retiring = new Set<Promise<void>>();
  private idle = new Map<string, { expiresAt: number; deadline: number }>();
  private retiredIds = new Set<string>();
  private retiredCredentials = new Set<string>();
  private needsReplacement = new Set<string>();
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

  // Only the trusted publication can advance this deadline. In particular an
  // open viewer, pending handoff or in-flight operation cannot defer retirement.
  private expireIdle(now = this.clock.now(), mono = performance.now()) {
    let next = Infinity;
    for (const [id, limit] of this.idle) {
      const ms = Math.min(limit.expiresAt - now, limit.deadline - mono);
      if (ms > 0) {
        next = Math.min(next, ms);
        continue;
      }
      const scope = this.active.get(id);
      if (!scope) continue;
      this.retiredIds.add(scope.binding.scopeId);
      this.retiredCredentials.add(credentials(scope.binding));
      this.needsReplacement.add(id);
      if (this.watermark) this.watermark.digest = "";
      this.detach(scope);
    }
    return next;
  }

  private expire = () => {
    if (!this.lease || this.lost) return;
    const ms = Math.min(this.expireIdle(), this.remaining());
    if (ms > 0) {
      this.timer = this.clock.schedule(this.expire, ms);
      return;
    }
    this.lost = true;
    for (const scope of this.active.values()) this.detach(scope);
    this.active.clear();
    this.blocked.clear();
  };

  isShared(id: string) {
    return !this.blocked.has(id) && !this.needsReplacement.has(id) && !this.active.has(id);
  }

  get(id: string) {
    if (this.idle.has(id)) this.expireIdle();
    if (this.blocked.has(id) || this.needsReplacement.has(id)) invalid();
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
    this.idle.delete(id);
    this.disconnect(id);
    const final = scope.close().catch(() => undefined);
    this.retiring.add(final);
    void final.then(() => this.retiring.delete(final));
  }

  private planScopes(
    scopes: ServiceNetworkBinding[],
    now: number,
    mono: number,
    live: boolean,
  ): { keep: Set<string>; limits: Map<string, { expiresAt: number; deadline: number }> } {
    if (this.retiredIds.size + scopes.length > maxRetired) invalid();
    const keep = new Set<string>();
    const limits = new Map<string, { expiresAt: number; deadline: number }>();
    for (const binding of scopes) {
      const { conversationId: id, scopeId, idleExpiresAt } = binding;
      if (
        this.retiredIds.has(scopeId) ||
        this.retiredCredentials.has(credentials(binding)) ||
        !(idleExpiresAt > now)
      )
        invalid();
      let until = mono + (idleExpiresAt - now);
      const old = this.active.get(id)?.binding;
      const prior = this.idle.get(id);
      if (live && old && prior && old.scopeId === scopeId) {
        // Wall rollback and ordinary lease renewal cannot buy more idle time.
        if (prior.expiresAt === idleExpiresAt) until = Math.min(until, prior.deadline);
        if (digest(old.proxy) === digest(binding.proxy)) keep.add(id);
      }
      limits.set(id, { expiresAt: idleExpiresAt, deadline: until });
    }
    return { keep, limits };
  }

  private installAdditions(additions: ServiceNetworkBinding[]): void {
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
  }

  // Publication has no await point. Only changed conversations lose their
  // sessions. Unrelated requests continue using their original target.
  async apply(input: ServiceNetworkEnvelope) {
    const { epoch, revision, expiresAt, scopes } = input;
    const now = this.clock.now();
    const mono = performance.now();
    this.expireIdle(now, mono);
    const budget = expiresAt - now;
    if (
      input.service !== "browser.browser" ||
      !(budget > 0 && budget <= SERVICE_NETWORK_MAX_LEASE_MS)
    )
      invalid();
    const deadline = mono + budget;
    const previous = this.watermark;
    const live = previous?.epoch === epoch && !this.lost && this.remaining() > 0;
    const hash = digest(input);
    if (previous?.epoch === epoch && revision <= previous.revision) {
      if (!live || revision !== previous.revision || previous.digest !== hash) invalid();
      return;
    }
    this.watermark = { epoch, revision, digest: "" };
    const { keep, limits } = this.planScopes(scopes, now, mono, live);
    for (const [id, scope] of this.active) if (!keep.has(id)) this.detach(scope);
    this.installAdditions(scopes.filter((b) => !keep.has(b.conversationId)));
    if (this.timer !== undefined) this.clock.cancel(this.timer);
    this.idle = limits;
    this.lease = { expiresAt, deadline };
    this.watermark.digest = hash;
    this.lost = false;
    this.expire();
    if (this.lost || !this.watermark.digest) invalid();
    // A confirmed full snapshot explicitly returns omitted conversations to
    // shared use. Their retired IDs and proxy credentials stay fenced.
    this.needsReplacement.clear();
  }

  async forget(matches: (scope: T) => boolean) {
    for (const scope of this.active.values()) {
      if (!matches(scope)) continue;
      if (this.watermark) this.watermark.digest = "";
      this.detach(scope);
    }
  }

  async close() {
    if (this.timer !== undefined) this.clock.cancel(this.timer);
    this.lost = true;
    for (const scope of this.active.values()) this.detach(scope);
    await Promise.all(this.retiring);
  }
}
