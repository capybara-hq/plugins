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
  restarting,
  SHORT_TIMEOUT_MS,
  within,
} from "./device-link.js";
import { type SetupState, USAGE_REFRESH_MS } from "./page-types.js";
import { canDetect, type DiscoveryDevice, freshDetection } from "./selection.js";
import { SERVICE } from "./service.js";
import type { Owner, Store, UsageRow } from "./store.js";

/** How long one asked-for detect may run before another replica or call asks again. */
const DETECT_CLAIM_GUARD_MS = 30_000;
export const STARTING_CLAIM = "starting";
export const STARTING_GUARD_MS = 120_000;
/** How long one asked-for usage probe may run before it is asked again (agy takes 4–8 s). */
const USAGE_CLAIM_GUARD_MS = 60_000;
/** A management read can return from cache while the daemon finishes a background probe. */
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

/** A terminal kernel outcome after this claim settles even a detached action.
 * An older running record can belong to the service being replaced. */
export function startPending(device: PersonalDeviceView, claimedAt: Date | undefined) {
  if (!claimedAt) return false;
  const outcome = device.hostServiceStarts.find((s) => s.service === SERVICE);
  return (
    !outcome || outcome.state === "waiting" || !(Date.parse(outcome.at) >= claimedAt.getTime())
  );
}

export function setupState({ device, state, starting }: DiscoveryDevice): SetupState {
  if (!device.online || device.hostServices !== true) return "unknown";
  if (restarting(device)) return "restarting";
  const starts = device.hostServiceStarts.filter((s) => s.service === SERVICE);
  if (starts.length > 1) return "unknown";
  const latest = starts[0];
  if (starting) return "waiting";
  if (latest?.state === "denied") return "blocked";
  if (state?.blocked?.code === "not_running")
    return latest?.state === "waiting" ? "waiting" : "setup";
  if (state?.blocked) return "blocked";
  if (!latest) return "setup";
  if (latest.state === "running" || latest.state === "waiting") return latest.state;
  return "unknown";
}

export function createRefresher(deps: RefreshDeps) {
  const { store, deviceAccess, log, now } = deps;
  const request = daemonRequest(deviceAccess);
  const waitMs = deps.waitMs ?? BACKGROUND_WAIT_MS;

  /** A confirmed stop supersedes a recorded running outcome only for this
   * observation. A newer start or a newer cache write wins over a late error. */
  async function noteStopped(owner: Owner, source: DiscoveryDevice, error: unknown) {
    if (
      typeof error !== "object" ||
      !error ||
      !("name" in error) ||
      error.name !== "DeviceAccessError" ||
      !("code" in error) ||
      error.code !== "not_running"
    )
      return false;
    const { deviceId } = source.device;
    const latest = (await deviceAccess.personalDevices(owner)).find((d) => d.deviceId === deviceId);
    if (!latest || !canDetect({ ...source, device: latest })) return false;
    const recordedAt = (d: PersonalDeviceView) =>
      d.hostServiceStarts.find((s) => s.service === SERVICE)?.at;
    if (recordedAt(latest) !== recordedAt(source.device)) return false;
    return store.markStopped(owner, deviceId, source.state?.revision);
  }

  async function invalidatePrevious(
    owner: Owner,
    deviceId: string,
    kind: AgentKind,
    usage: UsageRow[],
  ) {
    const previous = usage.find((r) => r.deviceId === deviceId && r.kind === kind);
    if (!previous) return false;
    await store.invalidateUsage(owner, previous);
    return true;
  }

  function dueProbes(source: DiscoveryDevice, kinds: AgentKind[], usage: UsageRow[]) {
    const deviceId = source.device.deviceId;
    const at = now().getTime();
    const probes: AgentRequest[] = [];
    if (!freshDetection(source.state, at)) probes.push({ op: "detect", background: true });
    for (const kind of kinds) {
      const row = usage.find((r) => r.deviceId === deviceId && r.kind === kind);
      if (!row || at - row.fetchedAt.getTime() > USAGE_REFRESH_MS)
        probes.push({ op: "usage", kind, background: true });
    }
    return probes;
  }

  /** Only management reads ask for quota. All passive calls require a running service. */
  async function refreshIfDue(
    a: {
      orgId: string;
      accountId: string;
      person: DevicePersonHandle;
      signal?: AbortSignal | undefined;
    },
    source: DiscoveryDevice,
    kinds: AgentKind[],
    usage: UsageRow[],
  ) {
    if (!canDetect(source)) return { asked: false, restarting: false };
    const owner = { orgId: a.orgId, accountId: a.accountId };
    const deviceId = source.device.deviceId;
    const probes = dueProbes(source, kinds, usage);
    if (!probes.length) return { asked: false, restarting: false };
    let detached = false;
    let rotating = false;
    let stopped = false;
    let invalidated = false;
    const work = Promise.all(
      probes.map(async (ask) => {
        const quota = ask.op === "usage";
        const key = quota ? `usage-${ask.kind}` : "detect";
        if (
          !(await store.claimRefresh(
            owner,
            deviceId,
            key,
            quota ? USAGE_CLAIM_GUARD_MS : DETECT_CLAIM_GUARD_MS,
          ))
        )
          return true;
        if (detached || a.signal?.aborted) {
          await store.releaseClaim(owner, deviceId, key);
          return false;
        }
        try {
          const reply = await request({ person: a.person, deviceId }, ask, SHORT_TIMEOUT_MS, true);
          if (!reply.ok && quota)
            invalidated =
              (await invalidatePrevious(owner, deviceId, ask.kind, usage)) || invalidated;
          return reply.ok;
        } catch (e) {
          await store.releaseClaim(owner, deviceId, key);
          if (isRestarting(e)) rotating = true;
          else if (await noteStopped(owner, source, e)) stopped = true;
          else log.info("local-agents: background probe unavailable", { deviceId, key });
          return rotating;
        }
      }),
    );
    const results = await within(work, waitMs, a.signal);
    detached = true;
    return {
      asked: results === undefined || results.some(Boolean),
      restarting: rotating,
      stopped,
      invalidated,
    };
  }

  // "starting" is owned by the management action. While it is live even a previous
  // running outcome can refer to the service being replaced.
  async function snapshot(owner: Owner, devices: PersonalDeviceView[]): Promise<DiscoveryDevice[]> {
    const ids = devices.map((d) => d.deviceId);
    const [states, starting] = await Promise.all([
      store.deviceStates(owner, ids),
      store.claimedWithin(owner, ids, STARTING_CLAIM, STARTING_GUARD_MS),
    ]);
    const times = await store.claimTimes(owner, starting, STARTING_CLAIM);
    return devices.map((device) => {
      let state = states.find((s) => s.deviceId === device.deviceId);
      const retryAt = state?.blocked?.retryAt;
      const start = device.hostServiceStarts.find((s) => s.service === SERVICE);
      if (
        state &&
        retryAt !== undefined &&
        start?.state === "running" &&
        Date.parse(start.at) >= retryAt
      )
        state = { ...state, blocked: null };
      return { device, state, starting: startPending(device, times.get(device.deviceId)) };
    });
  }

  async function probe(
    a: ConversationTargetCall,
    owner: Owner,
    source: DiscoveryDevice,
    expired: () => boolean,
  ) {
    const deviceId = source.device.deviceId;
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
      if (isScopeRefusal(e) || (await noteStopped(owner, source, e)))
        await store.releaseClaim(owner, deviceId, "detect");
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
      due.map(async (source) =>
        (await probe(a, owner, source, expired)) ? source.device.deviceId : undefined,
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
  async function discover(a: ConversationTargetCall, devices: PersonalDeviceView[]) {
    const owner = { orgId: a.orgId, accountId: a.accountId };
    const initial = await snapshot(owner, devices);
    const eligible = initial.filter(canDetect);
    const due = eligible.filter((s) => !freshDetection(s.state, now().getTime()));
    let detached = false;
    const expired = () => detached || a.signal.aborted;
    a.signal.throwIfAborted();
    await within(waitForEvents(a, owner, due, expired), waitMs, a.signal);
    detached = true;
    a.signal.throwIfAborted();
    if (!due.length) return initial;
    const ids = new Set(initial.map((s) => s.device.deviceId));
    const current = (await deviceAccess.personalDevices(owner)).filter((d) => ids.has(d.deviceId));
    return snapshot(owner, current);
  }

  return { refreshIfDue, discover, snapshot, noteStopped };
}
