// Inventory comes from service startup and explicit rescans. All probes
// run in the background on an already running service.
import type {
  DeviceAccessCtx,
  DevicePersonHandle,
  Logger,
  PersonalDeviceView,
  UiOrgActionArgs,
} from "@capybara-hq/plugin-sdk";
import { AGENT_KINDS, type AgentKind } from "../daemon/protocol.js";
import { daemonRequest, isRestarting, restarting, within } from "./device-link.js";

import { deniedSince, NOT_STARTED, START_DENIED, START_DIALOG_MS } from "./page-helpers.js";
import { type SetupState, USAGE_REFRESH_MS } from "./page-types.js";
import { canDetect, type DiscoveryDevice, selectAgent } from "./selection.js";
import { SERVICE } from "./service.js";
import type { AddedAgent, Blocked, Owner, Store, UsageRow } from "./store.js";

export const STARTING_CLAIM = "starting";
export const STARTING_GUARD_MS = 120_000;
/** How long one asked-for usage probe may run before it is asked again (agy takes 4–8 s). */
export const PROBE_GUARD_MS = 60_000;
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

function dialogState(device: PersonalDeviceView, now: number) {
  const start = device.hostServiceStarts.find((s) => s.service === SERVICE);
  if (start?.state !== "waiting") return;
  const at = Date.parse(start.at);
  // An unknown dialog age is not permission to prompt again.
  return at > 0 && now - at >= START_DIALOG_MS ? "expired" : "pending";
}

// Read the claim generation without an age filter. finishClaim compares it
// atomically so a stale reader cannot release a newer attempt.
async function settleStarts(ctx: RefreshDeps, owner: Owner, devices: PersonalDeviceView[]) {
  const times = await ctx.store.claimTimes(
    owner,
    devices.map((d) => d.deviceId),
    STARTING_CLAIM,
  );
  const now = ctx.now().getTime();
  await Promise.all(
    devices.map(async (device) => {
      const { deviceId } = device;
      const since = times.get(deviceId);
      if (!since || !device.online || device.hostServices !== true || restarting(device)) return;
      if (device.hostServiceStarts.filter((s) => s.service === SERVICE).length > 1) return;
      let block: Blocked | null = null;
      if (deniedSince(device, since)) {
        block = { ...START_DENIED, retryAt: since.getTime() };
        ctx.log.info("local-agents: a start was refused as denied on the device", {
          orgId: owner.orgId,
          deviceId,
          code: block.code,
          inferred: false,
        });
      } else if (startPending(device, since)) {
        if (now - since.getTime() < START_DIALOG_MS || dialogState(device, now) === "pending")
          return;
        block = { ...NOT_STARTED, retryAt: since.getTime() };
      }
      await ctx.store.finishClaim(owner, deviceId, STARTING_CLAIM, since, block);
    }),
  );
}

export function setupState({ device, state, starting, dialog }: DiscoveryDevice): SetupState {
  if (!device.online || device.hostServices !== true) return "unknown";
  if (restarting(device)) return "restarting";
  const starts = device.hostServiceStarts.filter((s) => s.service === SERVICE);
  if (starts.length > 1) return "unknown";
  const latest = starts[0];
  if (starting || dialog === "pending") return "waiting";
  if (dialog === "expired") return "blocked";
  if (latest?.state === "denied") return "blocked";
  if (state?.blocked?.code === "not_running")
    return latest?.state === "waiting" ? "waiting" : "setup";
  if (state?.blocked) return "blocked";
  if (!latest) return "setup";
  if (latest.state === "running" || latest.state === "waiting") return latest.state;
  return "unknown";
}

function runningAt(device: PersonalDeviceView) {
  const starts = device.hostServiceStarts.filter((s) => s.service === SERVICE);
  return starts.length === 1 && starts[0]?.state === "running" ? starts[0].at : undefined;
}

/** A later start (including from an existing conversation) can disprove a stop.
 * Inventory alone and the original running outcome cannot. */
function supersedesStop(device: PersonalDeviceView, block: Blocked | null) {
  if (
    (block?.code === "not_started" || block?.code === "start_denied") &&
    block.retryAt !== undefined
  )
    return Date.parse(runningAt(device) ?? "") >= block.retryAt;
  if (block?.code !== "not_running" || !block.stoppedStartAt) return false;
  const at = Date.parse(runningAt(device) ?? "");
  return (
    at > Date.parse(block.stoppedStartAt) && (block.retryAt === undefined || at >= block.retryAt)
  );
}

type Caller = Owner & { person: DevicePersonHandle; signal?: AbortSignal | undefined };

interface RefresherCtx {
  store: Store;
  deviceAccess: Pick<DeviceAccessCtx, "hostRequest" | "personalDevices">;
  request: ReturnType<typeof daemonRequest>;
  log: Logger;
  now: () => Date;
  waitMs: number;
}

function isNotRunningError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "DeviceAccessError" &&
    "code" in error &&
    error.code === "not_running"
  );
}

/** A confirmed stop supersedes a recorded running outcome only for this
 * observation. A newer start or a newer cache write wins over a late error. */
async function noteServiceStopped(
  ctx: RefresherCtx,
  owner: Owner,
  source: DiscoveryDevice,
  observedAt: string | undefined,
  error: unknown,
): Promise<boolean> {
  if (!isNotRunningError(error)) return false;
  const { deviceId } = source.device;
  const latest = (await ctx.deviceAccess.personalDevices(owner)).find(
    (d) => d.deviceId === deviceId,
  );
  if (!latest || !canDetect({ ...source, device: latest })) return false;
  if (!observedAt || runningAt(latest) !== observedAt) return false;
  return ctx.store.markStopped(owner, deviceId, source.state?.revision, observedAt);
}

function dueUsageProbes(
  now: () => Date,
  source: DiscoveryDevice,
  kinds: AgentKind[],
  usage: UsageRow[],
): AgentKind[] {
  const deviceId = source.device.deviceId;
  const at = now().getTime();
  const probes: AgentKind[] = [];
  for (const kind of kinds) {
    const row = usage.find((r) => r.deviceId === deviceId && r.kind === kind);
    if (!row || at - row.fetchedAt.getTime() > USAGE_REFRESH_MS) probes.push(kind);
  }
  return probes;
}

// A slow acknowledgement leaves its claim visible to polling. Never
// dispatch a new request after losing the caller's person handle.
function acknowledgeCall<A extends Caller, T>(
  waitMs: number,
  a: A,
  operation: (args: A) => Promise<T>,
) {
  const deadline = AbortSignal.timeout(waitMs);
  const signal = a.signal ? AbortSignal.any([a.signal, deadline]) : deadline;
  return within(operation({ ...a, signal }), waitMs, signal);
}

async function runBackgroundProbe(
  ctx: RefresherCtx,
  a: Caller,
  source: DiscoveryDevice,
  usage: UsageRow[],
  kind?: AgentKind,
): Promise<void> {
  const owner = { orgId: a.orgId, accountId: a.accountId };
  const { deviceId } = source.device;
  const observedAt = runningAt(source.device);
  const key = kind ? `usage-${kind}` : "detect";
  if (!(await ctx.store.claimRefresh(owner, deviceId, key, PROBE_GUARD_MS))) return;
  if (a.signal?.aborted) {
    await ctx.store.releaseClaim(owner, deviceId, key);
    return;
  }
  try {
    const reply = await ctx.request(
      { person: a.person, deviceId },
      kind ? { op: "usage", kind, background: true } : { op: "detect", background: true },
      BACKGROUND_WAIT_MS,
      true,
    );
    if (!reply.ok) throw Error("Background probe was refused.");
  } catch (error) {
    await ctx.store.releaseClaim(owner, deviceId, key);
    if (
      !isRestarting(error) &&
      !(await noteServiceStopped(ctx, owner, source, observedAt, error)) &&
      kind
    ) {
      const previous = usage.find((r) => r.deviceId === deviceId && r.kind === kind);
      if (previous) await ctx.store.invalidateUsage(owner, previous);
    }
    throw error;
  }
}

async function refreshSourceIfDue(
  ctx: RefresherCtx,
  a: Caller,
  source: DiscoveryDevice,
  kinds: AgentKind[],
  usage: UsageRow[],
) {
  const probes = dueUsageProbes(ctx.now, source, kinds, usage);
  if (!probes.length || !canDetect(source)) return { asked: false, restarting: false };
  const results = await acknowledgeCall(ctx.waitMs, a, (args) =>
    Promise.allSettled(probes.map((kind) => runBackgroundProbe(ctx, args, source, usage, kind))),
  );
  const rotating = results?.some((r) => r.status === "rejected" && isRestarting(r.reason)) ?? false;
  if (results?.some((r) => r.status === "rejected") && !rotating)
    ctx.log.info("local-agents: background probe unavailable", {
      deviceId: source.device.deviceId,
    });
  return {
    asked: !results || results.some((r) => r.status === "fulfilled"),
    restarting: rotating,
    probed: true,
  };
}

// "starting" is owned by the management action. While it is live even a previous
// running outcome can refer to the service being replaced.
async function snapshotDevices(
  ctx: RefreshDeps,
  owner: Owner,
  devices: PersonalDeviceView[],
): Promise<DiscoveryDevice[]> {
  const { store } = ctx;
  const ids = devices.map((d) => d.deviceId);
  const [states, starting] = await Promise.all([
    store.deviceStates(owner, ids),
    store.claimedWithin(owner, ids, STARTING_CLAIM, STARTING_GUARD_MS),
  ]);
  const times = await store.claimTimes(owner, starting, STARTING_CLAIM);
  return devices.map((device) => {
    let state = states.find((s) => s.deviceId === device.deviceId);
    if (state && supersedesStop(device, state.blocked)) state = { ...state, blocked: null };
    const dialog = dialogState(device, ctx.now().getTime());
    return {
      device,
      state,
      starting: startPending(device, times.get(device.deviceId)),
      dialog,
    };
  });
}

function selectQuotaKinds(
  now: () => Date,
  source: DiscoveryDevice,
  preferences: AddedAgent[],
): AgentKind[] {
  const at = now().getTime();
  return AGENT_KINDS.filter((kind) => {
    const selected = selectAgent(source, kind, preferences, at);
    return selected.visible && selected.launchable;
  });
}

async function refreshDeviceUsage(
  ctx: RefresherCtx,
  a: UiOrgActionArgs,
  source: DiscoveryDevice,
): Promise<void> {
  if (!canDetect(source)) return;
  const owner = { orgId: a.orgId, accountId: a.accountId };
  const { deviceId } = source.device;
  if (await ctx.store.pendingRefresh(owner, [deviceId], false, PROBE_GUARD_MS)) return;
  const kinds = selectQuotaKinds(ctx.now, source, await ctx.store.addedAgents(owner));
  const reports = await ctx.store.usage(owner, [deviceId]);
  const results = await Promise.allSettled(
    kinds.map((kind) => runBackgroundProbe(ctx, a, source, reports, kind)),
  );
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

export function createRefresher(deps: RefreshDeps) {
  const ctx: RefresherCtx = {
    store: deps.store,
    deviceAccess: deps.deviceAccess,
    request: daemonRequest(deps.deviceAccess),
    log: deps.log,
    now: deps.now,
    waitMs: deps.waitMs ?? BACKGROUND_WAIT_MS,
  };

  return {
    acknowledge: <A extends Caller, T>(a: A, operation: (args: A) => Promise<T>) =>
      acknowledgeCall(ctx.waitMs, a, operation),
    refreshIfDue: (a: Caller, source: DiscoveryDevice, kinds: AgentKind[], usage: UsageRow[]) =>
      refreshSourceIfDue(ctx, a, source, kinds, usage),
    settleStarts: (owner: Owner, devices: PersonalDeviceView[]) =>
      settleStarts(ctx, owner, devices),
    snapshot: (owner: Owner, devices: PersonalDeviceView[]) => snapshotDevices(ctx, owner, devices),
    quotaKinds: (source: DiscoveryDevice, preferences: AddedAgent[]) =>
      selectQuotaKinds(ctx.now, source, preferences),
    rescan: (a: UiOrgActionArgs, source: DiscoveryDevice) => runBackgroundProbe(ctx, a, source, []),
    refreshDevice: (a: UiOrgActionArgs, source: DiscoveryDevice) =>
      refreshDeviceUsage(ctx, a, source),
  };
}
