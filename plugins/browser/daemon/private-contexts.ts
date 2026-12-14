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
function invalid(): never {
  throw new Error("Browser network scope unavailable");
}

// The device supervisor authenticates the enrollment and persists the high-water mark.
// The daemon has no restore path. Only a fresh first-frame control can install a binding.
export class PrivateContexts<T extends Context> {
  private active = new Map<string, T>();
  private queue = Promise.resolve();
  private changing = false;
  private failed = false;
  private timer: unknown;
  private lease?: {
    epoch: string;
    revision: number;
    digest: string;
    expiresAt: number;
    deadline: number;
  };
  private lost = false;

  constructor(
    private clock: Clock,
    private make: (binding: ServiceNetworkBinding) => T,
    private disconnect: (conversationId: string) => void,
  ) {}

  private enqueue(fn: () => Promise<void>) {
    const job = this.queue.then(fn);
    this.queue = job.catch(() => undefined);
    return job;
  }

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
    const lease = this.lease;
    void this.enqueue(async () => {
      if (this.lease === lease) await this.replace([]);
    }).catch(() => undefined);
  };

  get(id: string) {
    if (this.failed || this.changing) invalid();
    if (this.active.has(id) && (this.lost || !(this.remaining() > 0))) {
      this.expire();
      invalid();
    }
    return this.active.get(id);
  }

  values() {
    return this.active.values();
  }

  apply(input: ServiceNetworkEnvelope) {
    const { epoch, revision, expiresAt, scopes } = input;
    const budget = expiresAt - this.clock.now();
    const deadline = performance.now() + budget;
    return this.enqueue(async () => {
      if (
        this.failed ||
        input.service !== "browser.browser" ||
        !(budget > 0 && budget <= SERVICE_NETWORK_MAX_LEASE_MS) ||
        deadline <= performance.now() ||
        expiresAt <= this.clock.now()
      )
        invalid();
      const previous = this.lease;
      const hash = digest(input);
      const same = previous?.epoch === epoch;
      const live = same && !this.lost && this.remaining() > 0;
      if (same && revision <= previous.revision) {
        if (!live || revision !== previous.revision || previous.digest !== hash) invalid();
        return;
      }
      if (this.timer !== undefined) this.clock.cancel(this.timer);
      await this.replace(scopes, live);
      this.lease = { epoch, revision, digest: hash, expiresAt, deadline };
      this.lost = false;
      this.expire();
      if (this.lost) invalid();
    });
  }

  async forget(matches: (scope: T) => boolean) {
    await this.enqueue(async () => {
      const keep = [...this.active.values()].filter((scope) => !matches(scope));
      if (keep.length === this.active.size) return;
      if (this.lease) this.lease.digest = "";
      await this.replace(
        keep.map((s) => s.binding),
        true,
      );
    });
  }

  private async replace(bindings: ServiceNetworkBinding[], reuse = false) {
    this.changing = true;
    try {
      const keep = new Map<string, T>();
      for (const binding of bindings) {
        const old = this.active.get(binding.conversationId);
        if (reuse && old && digest(old.binding) === digest(binding))
          keep.set(binding.conversationId, old);
        else if (!old) this.disconnect(binding.conversationId);
      }
      const retiring: Promise<void>[] = [];
      for (const [id, scope] of this.active) {
        if (keep.has(id)) continue;
        this.disconnect(id);
        retiring.push(scope.close());
      }
      await Promise.all(retiring);
      for (const binding of bindings)
        if (!keep.has(binding.conversationId)) keep.set(binding.conversationId, this.make(binding));
      this.active = keep;
    } catch {
      this.failed = true;
      invalid();
    } finally {
      this.changing = false;
    }
  }

  close() {
    return this.enqueue(async () => {
      if (this.timer !== undefined) this.clock.cancel(this.timer);
      this.lost = true;
      await this.replace([]);
    });
  }
}
