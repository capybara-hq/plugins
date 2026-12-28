import type { UiActionResult, UiOrgActionArgs } from "@capybara-hq/plugin-sdk";
import type { AgentKind } from "../daemon/protocol.js";
import { isRestarting, refusalOf, restarting, within } from "./device-link.js";
import {
  DONE,
  deniedSince,
  deviceOf,
  NOT_YOUR_DEVICE,
  OFFLINE,
  ownerOf,
  type PageContext,
  ROTATING,
  record,
  refuse,
  START_DENIED,
  STARTING,
  STEP_DISABLED,
  singleId,
  stepOfBlocked,
  text,
  UNREACHABLE,
} from "./page-helpers.js";
import {
  ACTION_REFRESH_USAGE,
  ACTION_RESCAN,
  ACTION_SET_DEFAULTS,
  ACTION_SET_SHOW_IN_PICKER,
  ACTION_SETUP,
  QUERY_SETUP_STATUS,
  RESTARTING,
} from "./page-types.js";
import { STARTING_CLAIM, STARTING_GUARD_MS, setupState } from "./refresh.js";
import { canDetect, selectAgent, validChoices } from "./selection.js";
import type { AgentDefaults, Blocked } from "./store.js";
import { isKind } from "./target.js";

/** How a start of the host service ended (see `startHostService`). */
type StartOutcome = { ok: true } | { refused: Blocked } | { error: unknown };

async function runEnsureHostService(
  ctx: PageContext,
  a: UiOrgActionArgs,
  deviceId: string,
  claimedAt: Date,
  spec: Awaited<ReturnType<PageContext["spec"]>>,
): Promise<StartOutcome> {
  try {
    await ctx.deviceAccess.ensureHostService({ person: a.person, deviceId }, spec);
    return { ok: true };
  } catch (e) {
    const found = refusalOf(e);
    if (found === null) return { error: e };
    // a consent refusal without a reason is a denial in the dialog when the kernel saw one since
    // this start's claim (a disabled or unreadable machine setting comes with its reason)
    let inferred = false;
    if (found.code === "host_consent_missing" && found.reason === undefined) {
      try {
        inferred = deniedSince(await deviceOf(ctx, a, deviceId), claimedAt);
      } catch {
        inferred = false;
      }
    }
    if (inferred)
      ctx.log.info("local-agents: a start was refused as denied on the device", {
        orgId: a.orgId,
        deviceId,
        code: START_DENIED.code,
        inferred: true,
      });
    return { refused: inferred ? START_DENIED : found };
  }
}

/** Only explicit setup can start a service. A detached call keeps its claim
 * until a terminal outcome or a management read settles it. */
async function startHostService(
  ctx: PageContext,
  a: UiOrgActionArgs,
  deviceId: string,
): Promise<StartOutcome | undefined> {
  const owner = ownerOf(a);
  const spec = await ctx.spec();
  // Only the claim holder asks the device to start.
  if (!(await ctx.store.claimRefresh(owner, deviceId, STARTING_CLAIM, STARTING_GUARD_MS)))
    return undefined;
  const claimedAt = (await ctx.store.claimTimes(owner, [deviceId], STARTING_CLAIM)).get(deviceId);
  if (!claimedAt) return undefined;
  const [prior] = await ctx.store.deviceStates(owner, [deviceId]);
  const stopped =
    prior?.blocked?.code === "not_running"
      ? { ...prior.blocked, retryAt: claimedAt.getTime() }
      : null;
  if (prior?.blocked) await ctx.store.saveBlocked(owner, deviceId, stopped);
  let detached = false;
  const running = runEnsureHostService(ctx, a, deviceId, claimedAt, spec)
    .catch((error: unknown): StartOutcome => ({ error }))
    .then(async (out) => {
      // A detached action may end before the kernel receives the final outcome.
      if ("error" in out && detached) {
        ctx.log.info("local-agents: a start outlived the action; the page waits for its outcome", {
          orgId: a.orgId,
          deviceId,
          err: out.error instanceof Error ? out.error.message : String(out.error),
        });
        return out;
      }
      let block = "refused" in out ? out.refused : null;
      if ("error" in out) block = stopped;
      await ctx.store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, block);
      return out;
    });
  const out = await within(running, ctx.startWaitMs, a.signal);
  if (out === undefined) detached = true;
  return out;
}

async function runSetupAction(
  ctx: PageContext,
  a: UiOrgActionArgs,
  deviceId: string,
): Promise<UiActionResult> {
  const device = await deviceOf(ctx, a, deviceId);
  if (!device) return refuse(NOT_YOUR_DEVICE);
  const owner = ownerOf(a);
  const [source] = await ctx.refresher.snapshot(owner, [device]);
  if (!source) return refuse(NOT_YOUR_DEVICE);
  const state = setupState(source);
  const invalidate = [QUERY_SETUP_STATUS];
  if (state === "unknown") return refuse(device.online ? STEP_DISABLED.text : OFFLINE);
  if (state === "restarting") return { toast: RESTARTING, invalidate };
  if (state === "waiting") return { toast: STARTING, invalidate };
  if (state === "running") return { invalidate };
  // A detached attempt may already have a terminal denial. Settle before retrying.
  if (state === "blocked") {
    const since = (await ctx.store.claimTimes(owner, [deviceId], STARTING_CLAIM)).get(deviceId);
    if (since && deniedSince(device, since))
      await ctx.store.finishClaim(owner, deviceId, STARTING_CLAIM, since, START_DENIED);
  }
  const result = await startHostService(ctx, a, deviceId);
  if (!result) return { toast: STARTING, invalidate };
  if ("refused" in result)
    return { ...refuse(stepOfBlocked(result.refused, device.hostServices).text), invalidate };
  if ("error" in result) {
    if (isRestarting(result.error)) return { toast: RESTARTING, invalidate };
    return { ...refuse(UNREACHABLE), invalidate };
  }
  return { invalidate };
}

async function runPreferencesAction(
  ctx: PageContext,
  a: UiOrgActionArgs,
  p: Record<string, unknown>,
  deviceId: string,
  kind: AgentKind,
): Promise<UiActionResult> {
  const device = await deviceOf(ctx, a, deviceId);
  if (!device) return refuse(NOT_YOUR_DEVICE);
  const owner = ownerOf(a);
  const [source] = await ctx.refresher.snapshot(owner, [device]);
  const saved = await ctx.store.addedAgent(owner, deviceId, kind);
  if (!source) return refuse(NOT_YOUR_DEVICE);
  const selected = selectAgent(source, kind, saved ? [saved] : [], ctx.now().getTime());
  const invalid = refuse(
    text(
      "请刷新页面后选择设备提供的选项。",
      "Reload the page and select an option offered by the device.",
    ),
  );
  if (!saved && !selected.detected?.installed) return invalid;
  if (a.actionId === ACTION_SET_SHOW_IN_PICKER) {
    if (typeof p.showInPicker !== "boolean") return invalid;
    await ctx.store.setShowInPicker(owner, deviceId, kind, p.showInPicker);
    return DONE;
  }
  const defaults: AgentDefaults = {};
  for (const key of ["model", "effort", "mode"] as const) {
    const v = p[key];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string") return invalid;
    defaults[key] = v;
  }
  if (
    Object.keys(defaults).length &&
    (!selected.launchable || !selected.detected || !validChoices(selected.detected, defaults))
  )
    return invalid;
  await ctx.store.setDefaults(owner, deviceId, kind, defaults);
  return DONE;
}

async function runRescanAction(
  ctx: PageContext,
  a: UiOrgActionArgs,
  deviceId: string,
): Promise<UiActionResult> {
  const device = await deviceOf(ctx, a, deviceId);
  if (!device) return refuse(NOT_YOUR_DEVICE);
  if (!device.online) return refuse(OFFLINE);
  if (restarting(device)) return ROTATING;
  const [source] = await ctx.refresher.snapshot(ownerOf(a), [device]);
  if (!source || !canDetect(source)) return refuse(UNREACHABLE);
  try {
    await ctx.refresher.rescan(a, source);
    return DONE;
  } catch (error) {
    return isRestarting(error) ? ROTATING : { ...DONE, ...refuse(UNREACHABLE) };
  }
}

async function runRefreshUsageAction(
  ctx: PageContext,
  a: UiOrgActionArgs,
  deviceId?: string,
): Promise<UiActionResult> {
  const owner = ownerOf(a);
  const devices = await ctx.deviceAccess.personalDevices(owner);
  const targets = deviceId === undefined ? devices : devices.filter((d) => d.deviceId === deviceId);
  if (deviceId !== undefined && targets.length !== 1) return refuse(NOT_YOUR_DEVICE);
  if (deviceId !== undefined && !targets[0]?.online) return refuse(OFFLINE);
  const sources = await ctx.refresher.snapshot(owner, targets);
  const results = await Promise.allSettled(sources.map((s) => ctx.refresher.refreshDevice(a, s)));
  if (
    targets.some(restarting) ||
    results.some((r) => r.status === "rejected" && isRestarting(r.reason))
  )
    return ROTATING;
  if (results.some((r) => r.status === "rejected")) return { ...DONE, ...refuse(UNREACHABLE) };
  return DONE;
}

async function runManualAction(
  ctx: PageContext,
  a: UiOrgActionArgs,
  operation: (args: UiOrgActionArgs) => Promise<UiActionResult>,
): Promise<UiActionResult> {
  const run = (args: UiOrgActionArgs) =>
    operation(args).catch(() => ({ ...DONE, ...refuse(UNREACHABLE) }));
  return (await ctx.refresher.acknowledge(a, run)) ?? DONE;
}

export async function dispatchPageAction(
  ctx: PageContext,
  a: UiOrgActionArgs,
): Promise<UiActionResult> {
  const p = a.payload;
  const malformed = refuse(
    text(
      "无法完成这个操作，请刷新页面后重试。",
      "This could not be done. Reload the page and try again.",
    ),
  );
  if (!record(p)) return malformed;
  if (a.actionId === ACTION_REFRESH_USAGE && Object.keys(p).length === 0)
    return runManualAction(ctx, a, (args) => runRefreshUsageAction(ctx, args));
  const id = singleId(p);
  if (a.actionId === ACTION_RESCAN)
    return id ? runManualAction(ctx, a, (args) => runRescanAction(ctx, args, id)) : malformed;
  if (a.actionId === ACTION_SETUP) return id ? runSetupAction(ctx, a, id) : malformed;
  if (a.actionId === ACTION_REFRESH_USAGE)
    return id ? runManualAction(ctx, a, (args) => runRefreshUsageAction(ctx, args, id)) : malformed;
  if (
    typeof p.deviceId !== "string" ||
    !p.deviceId ||
    typeof p.kind !== "string" ||
    !isKind(p.kind)
  )
    return malformed;
  if (a.actionId !== ACTION_SET_DEFAULTS && a.actionId !== ACTION_SET_SHOW_IN_PICKER)
    return malformed;
  return runPreferencesAction(ctx, a, p, p.deviceId, p.kind);
}
