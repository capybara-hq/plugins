// Inventory comes from service startup and explicit rescans. Only the usage
// query sends background requests, and only to already running services.
import type {
  DeviceAccessCtx,
  DevicePersonHandle,
  Logger,
  PersonalDeviceView,
  UiOrgActionArgs,
} from "@capybara-hq/plugin-sdk";
import {
  AGENT_KINDS,
  type AgentKind,
  type AgentRequest,
  type UsageReport,
} from "../daemon/protocol.js";
import {
  daemonRequest,
  isRestarting,
  restarting,
  SHORT_TIMEOUT_MS,
  within,
} from "./device-link.js";
import { DETECT_MAX_DELAY_MS, parseDetections, parseUsageReport, usageHint } from "./mirror.js";
import { type SetupState, USAGE_REFRESH_MS } from "./page-types.js";
import { canDetect, type DiscoveryDevice, selectAgent } from "./selection.js";
import { SERVICE } from "./service.js";
import type { AddedAgent, Owner, Store, UsageRow } from "./store.js";

export const STARTING_CLAIM = "starting";
export const STARTING_GUARD_MS = 120_000;
/** How long one asked-for usage probe may run before it is asked again (agy takes 4–8 s). */
const USAGE_CLAIM_GUARD_MS = 60_000;
/** A management read can return from cache while the daemon finishes a background probe. */
export const BACKGROUND_WAIT_MS = 2_000;

export interface RefreshDeps {
  store: Store;
  deviceAccess: Pick<DeviceAccessCtx, "hostRequest" | "personalDevices">;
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
    if (previous) await store.invalidateUsage(owner, previous);
  }

  function dueProbes(source: DiscoveryDevice, kinds: AgentKind[], usage: UsageRow[]) {
    const deviceId = source.device.deviceId;
    const at = now().getTime();
    const probes: AgentKind[] = [];
    for (const kind of kinds) {
      const row = usage.find((r) => r.deviceId === deviceId && r.kind === kind);
      if (!row || at - row.fetchedAt.getTime() > USAGE_REFRESH_MS) probes.push(kind);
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
    const work = Promise.all(
      probes.map(async (kind) => {
        const key = `usage-${kind}`;
        if (!(await store.claimRefresh(owner, deviceId, key, USAGE_CLAIM_GUARD_MS))) return true;
        if (detached || a.signal?.aborted) {
          await store.releaseClaim(owner, deviceId, key);
          return false;
        }
        try {
          const reply = await request(
            { person: a.person, deviceId },
            { op: "usage", kind, background: true },
            SHORT_TIMEOUT_MS,
            true,
          );
          if (!reply.ok) await invalidatePrevious(owner, deviceId, kind, usage);
          return reply.ok;
        } catch (e) {
          await store.releaseClaim(owner, deviceId, key);
          if (isRestarting(e)) rotating = true;
          else if (!(await noteStopped(owner, source, e))) {
            await invalidatePrevious(owner, deviceId, kind, usage);
            log.info("local-agents: background probe unavailable", { deviceId, key });
          }
          return rotating;
        }
      }),
    );
    const results = await within(work, waitMs, a.signal);
    detached = true;
    return {
      asked: results === undefined || results.some(Boolean),
      restarting: rotating,
      probed: true,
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

  function quotaKinds(source: DiscoveryDevice, preferences: AddedAgent[]) {
    const at = now().getTime();
    return AGENT_KINDS.filter((kind) => {
      const selected = selectAgent(source, kind, preferences, at);
      return selected.visible && selected.launchable;
    });
  }

  async function probe(a: UiOrgActionArgs, source: DiscoveryDevice, body: AgentRequest) {
    const { deviceId } = source.device;
    const owner = { orgId: a.orgId, accountId: a.accountId };
    try {
      return await request({ person: a.person, deviceId }, body, 30000, true);
    } catch (error) {
      await noteStopped(owner, source, error);
      throw error;
    }
  }

  async function currentDevice(owner: Owner, deviceId: string) {
    const matches = (await deviceAccess.personalDevices(owner)).filter(
      (d) => d.deviceId === deviceId,
    );
    const [latest] = await snapshot(owner, matches);
    if (matches.length !== 1 || !latest || !canDetect(latest))
      throw new Error("Device unavailable.");
    return latest;
  }

  async function rescan(a: UiOrgActionArgs, source: DiscoveryDevice) {
    const owner = { orgId: a.orgId, accountId: a.accountId };
    const { deviceId } = source.device;
    const prior = await store.usage(owner, [deviceId]);
    const reply = await probe(a, source, { op: "detect" });
    const agents = reply.ok && "agents" in reply ? parseDetections(reply.agents) : null;
    if (!agents) throw new Error("Detection failed.");
    await currentDevice(owner, deviceId);
    if (!(await store.saveDetect(owner, deviceId, agents, DETECT_MAX_DELAY_MS)))
      throw new Error("No current detection report.");
    // A rescan may follow an account switch. Invalidate only the observed
    // revisions so a newer reading from another replica survives.
    await Promise.all(prior.map((row) => store.invalidateUsage(owner, row)));
  }

  async function refreshDevice(a: UiOrgActionArgs, source: DiscoveryDevice) {
    if (!canDetect(source)) return;
    const owner = { orgId: a.orgId, accountId: a.accountId };
    const { deviceId } = source.device;
    const kinds = quotaKinds(source, await store.addedAgents(owner));
    const reports = await store.usage(owner, [deviceId]);
    const results = await Promise.allSettled(
      kinds.map(async (kind) => {
        let report: UsageReport | null;
        try {
          const reply = await probe(a, source, { op: "usage", kind });
          report = reply.ok && "usage" in reply ? parseUsageReport(reply.usage) : null;
          if (!report) throw new Error("Quota refresh failed.");
        } catch (error) {
          await invalidatePrevious(owner, deviceId, kind, reports);
          throw error;
        }
        const latest = await currentDevice(owner, deviceId);
        if (!quotaKinds(latest, await store.addedAgents(owner)).includes(kind)) return;
        await store.saveUsage(owner, deviceId, kind, report, usageHint(report));
      }),
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  return { refreshIfDue, snapshot, quotaKinds, rescan, refreshDevice };
}
