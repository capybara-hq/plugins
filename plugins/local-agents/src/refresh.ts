import { USAGE_REFRESH_MS } from "./page-types.js";
// Discovery and management share the device cache, refresh claims and event mirror.
// Only the management path can ensure a service or request quota. Discovery sends
// requests with ifRunning and never falls back to starting a stopped service.

import type {
  ConversationTargetCall,
  DeviceAccessCtx,
  DevicePersonHandle,
  DeviceServiceSpec,
  Logger,
  PersonalDeviceView,
} from "@capybara-hq/plugin-sdk";
import type { AgentKind, AgentRequest } from "../daemon/protocol.js";
import {
  daemonRequest,
  isRestarting,
  isScopeRefusal,
  refusalOf,
  restarting,
  SHORT_TIMEOUT_MS,
  within,
} from "./device-link.js";
import { canDetect, type DiscoveryDevice, freshDetection } from "./selection.js";
import type { Blocked, DeviceState, Owner, Store, UsageRow } from "./store.js";

/** How long one asked-for detect may run before another replica or call asks again. */
const DETECT_CLAIM_GUARD_MS = 30_000;
export const STARTING_CLAIM = "starting";
export const STARTING_GUARD_MS = 120_000;
/** How long one asked-for usage probe may run before it is asked again (agy takes 4–8 s). */
const USAGE_CLAIM_GUARD_MS = 60_000;
/** How often a blocked device (consent) is checked again by passive reads. */
const UNBLOCK_CLAIM_GUARD_MS = 5_000;
/** How often owed deletions are tried on a device by passive reads. */
const DELETES_CLAIM_GUARD_MS = 30_000;

/**
 * The longest a passive read waits for the background work it started (the service's start may
 * take far longer on a device that never ran it): it answers from the cache after that.
 */
export const BACKGROUND_WAIT_MS = 2_000;

export interface RefreshDeps {
  store: Store;
  deviceAccess: Pick<DeviceAccessCtx, "ensureHostService" | "hostRequest" | "personalDevices">;
  spec: () => Promise<DeviceServiceSpec>;
  log: Logger;
  now: () => Date;
  /** {@link BACKGROUND_WAIT_MS}, shorter in tests. */
  waitMs?: number;
}

export interface RefreshResult {
  /** Why the service cannot be reached, as now known (null while it can be). */
  blocked: Blocked | null;
  /** Fresh results are on their way (a probe is asked or still running): read again soon. */
  asked: boolean;
  restarting?: boolean;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createRefresher(deps: RefreshDeps) {
  const { store, deviceAccess, log, now } = deps;
  const request = daemonRequest(deviceAccess);
  const waitMs = deps.waitMs ?? BACKGROUND_WAIT_MS;

  /** Delivers one owed deletion to the device's running daemon (kept owed on any failure). */
  async function deliverDelete(
    scope: { person: DevicePersonHandle; deviceId: string },
    owner: Owner,
    conversationId: string,
  ): Promise<void> {
    try {
      const r = await request(scope, { op: "delete", conversationId }, SHORT_TIMEOUT_MS, true);
      if (!r.ok) throw new Error(r.error);
      await store.clearPendingDelete(owner.orgId, conversationId);
    } catch (e) {
      log.warn("local-agents: an owed deletion did not reach the device; it stays owed", {
        orgId: owner.orgId,
        deviceId: scope.deviceId,
        conversationId,
        err: errText(e),
      });
    }
  }

  /**
   * Starts the background work due on the device and waits for it at most {@link waitMs}.
   * `kinds` are the agents whose usage is kept up to date. The person handle lives only during
   * the caller's call: work still running after the wait asks the daemon nothing more (its
   * claims are given up, so the next read asks again).
   */
  async function refreshIfDue(
    a: {
      orgId: string;
      accountId: string;
      person: DevicePersonHandle;
      signal?: AbortSignal | undefined;
    },
    device: PersonalDeviceView,
    state: DeviceState | undefined,
    kinds: AgentKind[],
    usage: UsageRow[],
  ): Promise<RefreshResult> {
    const owner: Owner = { orgId: a.orgId, accountId: a.accountId };
    const deviceId = device.deviceId;
    const blocked = state?.blocked ?? null;
    if (restarting(device)) return { blocked: null, asked: true, restarting: true };
    if (!device.online) return { blocked, asked: false };
    // a start that did not happen is asked again only by the person (a new prompt on the machine)
    if (blocked?.code === "not_started" || blocked?.code === "start_denied")
      return { blocked, asked: false };
    const at = now().getTime();
    const detectDue = state?.detectExpiresAt == null || state.detectExpiresAt.getTime() <= at;
    const usageDue = kinds.filter((k) => {
      const u = usage.find((r) => r.deviceId === deviceId && r.kind === k);
      return u === undefined || at - u.fetchedAt.getTime() > USAGE_REFRESH_MS;
    });
    const due = detectDue || usageDue.length > 0;

    const claimed: string[] = [];
    const claim = async (what: string, guardMs: number) => {
      const ok = await store.claimRefresh(owner, deviceId, what, guardMs);
      if (ok) claimed.push(what);
      return ok;
    };
    const asks: AgentRequest[] = [];
    if (detectDue && (await claim("detect", DETECT_CLAIM_GUARD_MS)))
      asks.push({ op: "detect", background: true });
    for (const kind of usageDue)
      if (await claim(`usage-${kind}`, USAGE_CLAIM_GUARD_MS))
        asks.push({ op: "usage", kind, background: true });
    // a blocked device is checked again soon, so a resolved block clears without waiting for a
    // probe's claim to pass
    const recheck =
      blocked !== null && asks.length === 0 && (await claim("unblock", UNBLOCK_CLAIM_GUARD_MS));
    const deletes = await store.pendingDeletes(owner, deviceId);
    const deliver = deletes.length > 0 && (await claim("deletes", DELETES_CLAIM_GUARD_MS));
    // a probe claimed by another call or replica is still running: fresh results are coming
    if (asks.length === 0 && !recheck && !deliver)
      return { blocked, asked: due && blocked === null };

    const scope = { person: a.person, deviceId };
    let detached = false;
    const release = (whats: string[]) =>
      Promise.all(whats.map((w) => store.releaseClaim(owner, deviceId, w))).catch((e: unknown) =>
        log.warn("local-agents: a refresh claim was not given up", { deviceId, err: errText(e) }),
      );

    const work = async (): Promise<RefreshResult> => {
      try {
        await deviceAccess.ensureHostService(scope, await deps.spec());
      } catch (e) {
        // nothing was asked: the next read may try again at once
        await release(claimed);
        if (isRestarting(e)) return { blocked: null, asked: true, restarting: true };
        const refused = refusalOf(e);
        if (refused === null) {
          // a handle bound to another device (the first message's call) or already revoked
          if (isScopeRefusal(e))
            log.info("local-agents: this call cannot reach the device", { deviceId });
          else
            log.warn("local-agents: the device's service did not start", {
              orgId: a.orgId,
              deviceId,
              err: errText(e),
            });
          return { blocked, asked: false };
        }
        if (JSON.stringify(blocked) !== JSON.stringify(refused))
          await store.saveBlocked(owner, deviceId, refused);
        return { blocked: refused, asked: false };
      }
      if (blocked !== null) await store.saveBlocked(owner, deviceId, null);
      if (detached) {
        // the caller answered already and its person handle is gone: the next read asks
        await release(claimed);
        return { blocked: null, asked: false };
      }
      let rotating = false;
      await Promise.all([
        ...(deliver ? deletes.map((id) => deliverDelete(scope, owner, id)) : []),
        ...asks.map((ask) =>
          request(scope, ask, SHORT_TIMEOUT_MS).then(
            (r) => {
              if (!r.ok)
                log.warn("local-agents: a background probe was refused", {
                  orgId: a.orgId,
                  deviceId,
                  error: r.error,
                });
            },
            async (e: unknown) => {
              await release([ask.op === "usage" ? `usage-${ask.kind}` : ask.op]);
              if (isRestarting(e)) {
                rotating = true;
                return;
              }
              log.warn("local-agents: a background probe was not asked", {
                orgId: a.orgId,
                deviceId,
                err: errText(e),
              });
            },
          ),
        ),
      ]);
      return rotating
        ? { blocked: null, asked: true, restarting: true }
        : { blocked: null, asked: due };
    };

    const running = work().catch((e: unknown): RefreshResult => {
      log.warn("local-agents: a background refresh failed", { deviceId, err: errText(e) });
      return { blocked, asked: false };
    });
    const r = await within(running, waitMs, a.signal);
    if (r !== undefined) return r;
    detached = true;
    // still starting the service: what the cache holds now, and more is coming
    return { blocked, asked: true };
  }

  // "starting" is owned by the management action. While it is live even a previous
  // running outcome can refer to the service being replaced.
  async function snapshot(owner: Owner, devices: PersonalDeviceView[]): Promise<DiscoveryDevice[]> {
    const ids = devices.map((d) => d.deviceId);
    const [states, starting] = await Promise.all([
      store.deviceStates(owner, ids),
      store.claimedWithin(owner, ids, STARTING_CLAIM, STARTING_GUARD_MS),
    ]);
    return devices.map((device) => ({
      device,
      state: states.find((s) => s.deviceId === device.deviceId),
      starting: starting.includes(device.deviceId),
    }));
  }

  async function probe(
    a: ConversationTargetCall,
    owner: Owner,
    deviceId: string,
    expired: () => boolean,
  ) {
    if (!(await store.claimRefresh(owner, deviceId, "detect", DETECT_CLAIM_GUARD_MS))) return true;
    if (expired()) {
      await store.releaseClaim(owner, deviceId, "detect");
      return false;
    }
    try {
      const reply = await request(
        { person: a.person, deviceId },
        { op: "detect", background: true },
        SHORT_TIMEOUT_MS,
        true,
      );
      return reply.ok;
    } catch (e) {
      // During creation the handle may allow only the chosen device. A scope
      // refusal says nothing about this other device or its service.
      if (isScopeRefusal(e)) await store.releaseClaim(owner, deviceId, "detect");
      else log.info("local-agents: passive detection unavailable", { deviceId });
      return false;
    }
  }

  async function waitForEvents(
    a: ConversationTargetCall,
    owner: Owner,
    due: DiscoveryDevice[],
    expired: () => boolean,
  ) {
    const waiting = await Promise.all(
      due.map(async ({ device: { deviceId } }) =>
        (await probe(a, owner, deviceId, expired)) ? deviceId : undefined,
      ),
    );
    const ids = waiting.filter((id): id is string => id !== undefined);
    if (!ids.length) return;
    // One batched read per interval, independent of the number of tools or devices.
    for (const delay of [100, 300, 600, 1000]) {
      if (expired()) return;
      const states = await store.deviceStates(owner, ids);
      if (
        states.length === ids.length &&
        states.every((state) => freshDetection(state, now().getTime()))
      )
        return;
      if (expired()) return;
      await new Promise<void>((resolve) =>
        AbortSignal.timeout(delay).addEventListener("abort", () => resolve(), { once: true }),
      );
    }
  }

  /** Ask only running services. Acknowledgement precedes the actual event, so
   * wait briefly for the shared cache, including claims held by other replicas. */
  async function discover(
    a: ConversationTargetCall,
    devices: PersonalDeviceView[],
    deliverDeletes = false,
  ) {
    const owner = { orgId: a.orgId, accountId: a.accountId };
    const initial = await snapshot(owner, devices);
    const eligible = initial.filter(canDetect);
    const due = eligible.filter((s) => !freshDetection(s.state, now().getTime()));
    let detached = false;
    const expired = () => detached || a.signal.aborted;
    a.signal.throwIfAborted();
    const deletes = deliverDeletes
      ? eligible.map(async ({ device: { deviceId } }) => {
          const ids = await store.pendingDeletes(owner, deviceId);
          if (
            !ids.length ||
            !(await store.claimRefresh(owner, deviceId, "deletes", DELETES_CLAIM_GUARD_MS))
          )
            return;
          if (expired()) return;
          await Promise.all(
            ids.map((id) => deliverDelete({ person: a.person, deviceId }, owner, id)),
          );
        })
      : [];
    await within(
      Promise.all([...deletes, waitForEvents(a, owner, due, expired)]),
      waitMs,
      a.signal,
    );
    detached = true;
    a.signal.throwIfAborted();
    if (!due.length) return initial;
    const ids = new Set(initial.map((s) => s.device.deviceId));
    const current = (await deviceAccess.personalDevices(owner)).filter((d) => ids.has(d.deviceId));
    return snapshot(owner, current);
  }

  return { refreshIfDue, discover, snapshot };
}
