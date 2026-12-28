import type { PersonalDeviceView, UiOrgQueryArgs } from "@capybara-hq/plugin-sdk";
import { localAgentModePolicy } from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind } from "../daemon/protocol.js";
import { MODE_LABELS } from "./client/copy.js";
import { restarting } from "./device-link.js";
import { LOGIN_COMMAND } from "./guidance.js";
import {
  deniedSince,
  deviceOf,
  displayedKinds,
  fixFor,
  NOT_STARTED,
  ownerOf,
  type PageContext,
  refusal,
  START_DENIED,
  START_DIALOG_MS,
  STEP_DISABLED,
  singleId,
  stepOfBlocked,
  text,
} from "./page-helpers.js";
import {
  type AgentView,
  type DevicesResult,
  type DeviceView,
  QUERY_USAGE,
  type SetupResult,
  type UsageResult,
  type UsageView,
} from "./page-types.js";
import {
  PROBE_GUARD_MS,
  STARTING_CLAIM,
  STARTING_GUARD_MS,
  setupState,
  startPending,
} from "./refresh.js";
import { canDetect, type DiscoveryDevice, selectAgent } from "./selection.js";
import { SERVICE } from "./service.js";
import type { AddedAgent } from "./store.js";
import { defaultModelUnavailable, labelOf } from "./target.js";

/** Check a detached start without asking the owner again. */
async function settleStart(
  ctx: PageContext,
  a: UiOrgQueryArgs,
  device: PersonalDeviceView,
  claimedAt: Date | undefined,
  expired: boolean,
): Promise<void> {
  const owner = ownerOf(a);
  const deviceId = device.deviceId;
  if (!claimedAt) return;
  if (deniedSince(device, claimedAt)) {
    ctx.log.info("local-agents: a start was refused as denied on the device", {
      orgId: a.orgId,
      deviceId,
      code: START_DENIED.code,
      inferred: false,
    });
    await ctx.store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, START_DENIED);
    return;
  }
  if (!startPending(device, claimedAt)) {
    await ctx.store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, null);
    return;
  }
  if (!expired) return;
  await ctx.store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, NOT_STARTED);
}

async function settlePendingStarts(
  ctx: PageContext,
  a: UiOrgQueryArgs,
  devices: PersonalDeviceView[],
  claimed: string[],
): Promise<void> {
  const owner = ownerOf(a);
  const [fresh, times] = await Promise.all([
    ctx.store.claimedWithin(owner, claimed, STARTING_CLAIM, START_DIALOG_MS),
    ctx.store.claimTimes(owner, claimed, STARTING_CLAIM),
  ]);
  await Promise.all(
    devices.map(async (d) => {
      if (!claimed.includes(d.deviceId) || restarting(d) || !d.online || d.hostServices !== true)
        return;
      await settleStart(ctx, a, d, times.get(d.deviceId), !fresh.includes(d.deviceId));
    }),
  );
}

async function loadPageData(ctx: PageContext, a: UiOrgQueryArgs) {
  const owner = ownerOf(a);
  const devices = await ctx.deviceAccess.personalDevices(owner);
  const ids = devices.map((d) => d.deviceId);
  const [preferences, usage, claimed] = await Promise.all([
    ctx.store.addedAgents(owner),
    a.query === QUERY_USAGE ? ctx.store.usage(owner, ids) : [],
    ctx.store.claimedWithin(owner, ids, STARTING_CLAIM, STARTING_GUARD_MS),
  ]);
  await settlePendingStarts(ctx, a, devices, claimed);
  const scanning =
    a.query === QUERY_USAGE
      ? await ctx.store.claimedWithin(owner, ids, "detect", PROBE_GUARD_MS)
      : [];
  const sources = await ctx.refresher.snapshot(
    owner,
    devices.filter((d) => !scanning.includes(d.deviceId)),
  );
  const rows = await Promise.all(
    sources.map(async (source) => {
      const kinds = a.query === QUERY_USAGE ? ctx.refresher.quotaKinds(source, preferences) : [];
      const result = await ctx.refresher.refreshIfDue(a, source, kinds, usage);
      return {
        source,
        rotating: restarting(source.device) || result.restarting,
        asked: result.asked,
        probed: result.probed,
      };
    }),
  );
  const asked =
    scanning.length > 0 ||
    (await ctx.store.pendingRefresh(
      owner,
      sources.filter(canDetect).map((s) => s.device.deviceId),
      a.query === QUERY_USAGE,
      PROBE_GUARD_MS,
    )) ||
    rows.some((r) => r.asked || r.rotating || setupState(r.source) === "waiting");
  if (!rows.some((r) => r.probed)) return { rows, preferences, usage, asked };
  // A slow quota call can outlive a connection, a preference or a sign-in.
  const current = (await ctx.deviceAccess.personalDevices(owner)).filter(
    (d) => ids.includes(d.deviceId) && !scanning.includes(d.deviceId),
  );
  const currentIds = current.map((d) => d.deviceId);
  const [latest, saved, reports] = await Promise.all([
    ctx.refresher.snapshot(owner, current),
    ctx.store.addedAgents(owner),
    ctx.store.usage(owner, currentIds),
  ]);
  // The devices query can finish before quota observes a stop. Re-read both
  // once on loss of eligibility, without polling on ordinary probe failures.
  const eligible = new Set(latest.filter(canDetect).map((s) => s.device.deviceId));
  const lostService = rows.some((r) => r.probed && !eligible.has(r.source.device.deviceId));
  return {
    rows: latest.map((source) => ({
      source,
      rotating: rows.some((r) => r.source.device.deviceId === source.device.deviceId && r.rotating),
    })),
    preferences: saved,
    usage: reports,
    asked: asked || lostService,
  };
}

function populateDetectedFields(
  view: AgentView,
  detect: AgentDetection,
  added: AddedAgent | undefined,
): void {
  if (detect.unavailable) view.unavailable = detect.unavailable;
  view.minVersion = detect.minVersion;
  view.outdated = detect.outdated;
  if (added && defaultModelUnavailable(added, detect)) view.defaultModelUnavailable = true;
  view.loggedIn = detect.loggedIn;
  for (const key of ["version", "testedUpTo", "checkedAt", "executablePath"] as const)
    if (detect[key] !== undefined) view[key] = detect[key];
  if (detect.installSource) view.installSource = detect.installSource;
  if (detect.versionStatus) view.versionStatus = detect.versionStatus;
}

function buildAgentView(
  ctx: PageContext,
  kind: AgentKind,
  source: DiscoveryDevice,
  preferences: AddedAgent[],
): AgentView {
  const { device, state } = source;
  const added = preferences.find((x) => x.deviceId === device.deviceId && x.kind === kind);
  const selected = selectAgent(source, kind, preferences, ctx.now().getTime());
  const detect = selected.detected;
  const blocked = refusal(state);
  const modes = selected.modes.map((m) => {
    const { tier, mayAsk, requiresOwnerReview, elevated } = localAgentModePolicy(
      kind,
      "person",
      m.id,
    );
    return {
      id: m.id,
      label: MODE_LABELS[kind][m.id] ?? { zh: m.label, en: m.label },
      noPrompts: elevated,
      tier,
      mayAsk,
      requiresOwnerReview,
    };
  });
  const view: AgentView = {
    kind,
    label: labelOf(kind),
    status: "unknown",
    found: detect === undefined ? null : detect.installed,
    defaultMode: localAgentModePolicy(kind, "person").mode,
    showInPicker: added?.showInPicker ?? true,
    defaults: selected.defaults,
    models: detect?.models ?? [],
    efforts: detect?.efforts ?? [],
    modes,
  };
  if (detect) populateDetectedFields(view, detect, added);
  if (!device.online) return view;
  if (selected.launchable && detect?.loggedIn === null) {
    const command = kind === "qwen" ? "qwen → /auth" : LOGIN_COMMAND[kind];
    view.loginHint = text(
      `无法确认登录状态。你可以先启动，如需登录，请在终端使用 ${command}。`,
      `Could not verify login. You can start now. If needed, sign in from a terminal with ${command}.`,
    );
  }
  if (blocked !== null)
    return { ...view, status: "pending", step: stepOfBlocked(blocked, device.hostServices) };
  if (device.hostServices !== true) return { ...view, status: "pending", step: STEP_DISABLED };
  if (detect === undefined) return view;
  const fix = fixFor(kind, detect);
  if (fix !== undefined) return { ...view, status: "pending", step: fix };
  return selected.launchable ? { ...view, status: "ready" } : view;
}

export async function queryDevices(ctx: PageContext, a: UiOrgQueryArgs): Promise<DevicesResult> {
  const { rows, preferences, asked } = await loadPageData(ctx, a);
  const out: DeviceView[] = rows.map(({ source, rotating }) => {
    const { device: d, state } = source;
    const blocked = refusal(state);
    const kinds = displayedKinds(source, preferences);
    const start = d.hostServiceStarts.find((s) => s.service === SERVICE);
    const view: DeviceView = {
      deviceId: d.deviceId,
      name: d.name,
      online: d.online,
      lastSeenAt: d.lastSeenAt ?? null,
      serviceVersion: start?.version ?? null,
      setupState: rotating ? "restarting" : setupState(source),
      agents: kinds.map((kind) => buildAgentView(ctx, kind, source, preferences)),
    };
    if (start) view.serviceState = start.state;
    if (rotating) {
      view.restarting = true;
      for (const agent of view.agents) {
        delete agent.step;
        agent.status = "unknown";
      }
      return view;
    }
    if (view.setupState === "waiting") view.starting = true;
    if (view.setupState === "blocked" && !blocked) view.step = stepOfBlocked(START_DENIED);
    if (d.online && blocked !== null) view.step = stepOfBlocked(blocked, d.hostServices);
    else if (d.online && d.hostServices !== true) view.step = STEP_DISABLED;
    return view;
  });
  return { devices: out, refreshing: asked };
}

export async function queryUsage(ctx: PageContext, a: UiOrgQueryArgs): Promise<UsageResult> {
  const { rows, usage, asked, preferences } = await loadPageData(ctx, a);
  const out: UsageView[] = [];
  for (const row of usage) {
    const matched = rows.find((r) => r.source.device.deviceId === row.deviceId);
    if (!matched || matched.rotating || !canDetect(matched.source)) continue;
    const { source } = matched;
    const selected = selectAgent(source, row.kind, preferences, ctx.now().getTime());
    if (
      !selected.visible ||
      !selected.launchable ||
      selected.detected?.checkedAt !== row.inventoryAt
    )
      continue;
    const base = {
      deviceId: row.deviceId,
      kind: row.kind,
      inventoryAt: row.inventoryAt,
      fetchedAt: row.fetchedAt.toISOString(),
    };
    if ("unsupported" in row.report) out.push({ ...base, unsupported: row.report.reason });
    else
      out.push({
        ...base,
        windows: row.report.windows.map((w) => ({
          id: w.id,
          label: w.label,
          leftPercent: Math.max(0, Math.min(100, Math.round(100 - w.usedPercent))),
          resetsAt: w.resetsAt,
        })),
        ...(row.report.plan !== undefined && { plan: row.report.plan }),
        ...(row.report.account !== undefined && { account: row.report.account }),
      });
  }
  return { usage: out, refreshing: asked };
}

export async function querySetupStatus(ctx: PageContext, a: UiOrgQueryArgs): Promise<SetupResult> {
  const id = singleId(a.params);
  if (!id) return { state: "unknown" };
  const device = await deviceOf(ctx, a, id);
  if (!device) return { state: "unknown" };
  const [source] = await ctx.refresher.snapshot(ownerOf(a), [device]);
  return { state: source ? setupState(source) : "unknown", name: device.name };
}
