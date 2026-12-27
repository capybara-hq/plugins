// The local agents page (`org.page` component "agents"): the server half. Queries read the
// caches the daemon's device events fill (store, mirror.ts) and ask for background refreshes;
// actions start a service or configure the person's agents per personal device. Everything is
// scoped to the acting person: the org and account come from the kernel's call args, the device
// calls go through the kernel's person handle (`{ person, deviceId }`), and a device that is not
// one of the person's personal devices is refused before anything is asked of it.

import type {
  DeviceAccessCtx,
  DeviceServiceSpec,
  ExtensionContext,
  JsonValue,
  Logger,
  PersonalDeviceView,
  UiActionResult,
  UiOrgActionArgs,
  UiOrgQueryArgs,
} from "@capybara-hq/plugin-sdk";
import { localAgentModePolicy } from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind, UsageReport } from "../daemon/protocol.js";
import { MODE_LABELS } from "./client/copy.js";
import {
  daemonRequest,
  isRestarting,
  REFUSAL_TEXT,
  refusalOf,
  restarting,
  within,
} from "./device-link.js";
import { INSTALL, LOGIN_COMMAND, UPGRADE_COMMAND } from "./guidance.js";
import { DETECT_FRESH_MS, parseDetections, parseUsageReport, usageHint } from "./mirror.js";
import {
  ACTION_REFRESH_USAGE,
  ACTION_SET_DEFAULTS,
  ACTION_SET_SHOW_IN_PICKER,
  ACTION_SETUP,
  type AgentView,
  type DevicesResult,
  type DeviceView,
  PAGE,
  QUERY_DEVICES,
  QUERY_SETUP_STATUS,
  QUERY_USAGE,
  RESTARTING,
  type SetupResult,
  type Step,
  type Text,
  type UsageResult,
  type UsageView,
} from "./page-types.js";
import {
  createRefresher,
  STARTING_CLAIM,
  STARTING_GUARD_MS,
  setupState,
  startPending,
} from "./refresh.js";
import {
  canDetect,
  type DiscoveryDevice,
  readiness,
  selectAgent,
  validChoices,
} from "./selection.js";
import { SERVICE } from "./service.js";
import type { AddedAgent, AgentDefaults, Blocked, Owner, Store } from "./store.js";
import { AGENT_TARGETS, defaultModelUnavailable, isKind, labelOf } from "./target.js";

/** The daemon's answer to a probe the person waits for (agy's usage takes 4–8 s). */
const PROBE_TIMEOUT_MS = 30_000;
/** A query's look at whether a waiting start is running now: short, a query answers quickly. */
const START_PROBE_TIMEOUT_MS = 2_000;

const text = (zh: string, en: string): Text => ({ zh, en });

/** The device program is too old for host services, or the machine is not a Mac. */
const STEP_UPDATE_DEVICE: Step = {
  text: text(
    "这台设备上的 capybara-device 不支持本地智能体：需要 macOS 上支持协议 10 的 capybara-device。请在这台电脑上更新 capybara-device，然后重新连接。",
    "This device's capybara-device cannot run local agents: they need capybara-device with protocol 10 support on macOS. Update capybara-device on that computer, then connect it again.",
  ),
};

const STEP_DISABLED: Step = {
  text: text(
    "请让电脑所有者在设备设置中开启主机服务，然后重试。",
    "Ask the owner to enable host services in the device settings, then try again.",
  ),
};

const OFFLINE: Text = text(
  "设备已离线，请先让它连接上线，再重试。",
  "The device is offline. Connect it, then try again.",
);

const NOT_YOUR_DEVICE: Text = text(
  "这不是你的个人设备。",
  "This is not one of your personal devices.",
);

const UNREACHABLE: Text = text(
  "暂时连不上这台设备，请稍后再试。",
  "The device could not be reached. Try again in a moment.",
);

/** What must be fixed on the device before the agent can run, from its detect result. */
export function fixFor(kind: AgentKind, d: AgentDetection): Step | undefined {
  const label = labelOf(kind);
  if (!d.installed) {
    const install = INSTALL[kind];
    if (d.unavailable === "legacy")
      return {
        ...install,
        text: text(
          "检测到旧版 Kimi CLI。请安装新版 Kimi Code CLI，并确保终端优先使用新版。",
          "A legacy Kimi CLI was found. Install Kimi Code CLI and put it first on the terminal PATH.",
        ),
      };
    if (d.unavailable === "identity")
      return {
        ...install,
        text: text(
          `无法确认 ${label} 的程序身份。请安装受支持的版本。`,
          `Could not verify the identity of ${label}. Install a supported version.`,
        ),
      };
    if (d.unavailable === "handshake")
      return {
        ...install,
        text: text(
          `${label} 未能建立 ACP 连接。请检查安装和版本。`,
          `${label} could not connect over ACP. Check its installation and version.`,
        ),
      };
    return install;
  }
  if (d.outdated) {
    const upgrade = UPGRADE_COMMAND[kind];
    return {
      text: text(
        `${label} ${d.version ?? ""} 低于最低版本 ${d.minVersion}，请升级后再试。`.replace(
          "  ",
          " ",
        ),
        `${label} ${d.version ?? ""} is older than the minimum ${d.minVersion}. Upgrade it, then try again.`.replace(
          "  ",
          " ",
        ),
      ),
      ...(upgrade !== undefined && { command: upgrade }),
    };
  }
  if (d.loggedIn === false) {
    const command = LOGIN_COMMAND[kind];
    if (kind === "qwen") {
      return {
        text: text(
          "Qwen Code 还没有登录。在终端运行 `qwen`，输入 `/auth` 登录或配置兼容 OpenAI 的服务，然后重试。",
          "Run `qwen` in a terminal and use `/auth` to sign in or configure an OpenAI-compatible provider, then try again.",
        ),
        command,
      };
    }
    return {
      text: text(
        `${label} 还没有登录。在终端运行 \`${command}\` 登录后再试。`,
        `${label} is not logged in. Run \`${command}\` in a terminal to log in, then try again.`,
      ),
      command,
    };
  }
  return undefined;
}

export interface PageDeps {
  store: Store;
  deviceAccess: Pick<DeviceAccessCtx, "personalDevices" | "ensureHostService" | "hostRequest">;
  spec: () => Promise<DeviceServiceSpec>;
  log: Logger;
  now?: () => Date;
  /** How long a query waits for background work (refresh.ts), shorter in tests. */
  backgroundWaitMs?: number;
  /** How long an action waits for a host service to start ({@link START_WAIT_MS}), shorter in tests. */
  startWaitMs?: number;
}

/** How long an action waits for the host service to start before it answers "starting". */
export const START_WAIT_MS = 3_000;
/**
 * The longest the machine shows the owner's dialog. A start the action's end cut (an isolated
 * revision's person handle ends with its invocation) keeps its claim; the page's reads then look
 * for the running service without asking anything, and past this a start not running is shown
 * as not started.
 */
export const START_DIALOG_MS = 90_000;
/** A cut start that was not running within {@link START_DIALOG_MS}. */
export const NOT_STARTED: Blocked = {
  code: "not_started",
  message: "The local agents service did not start on the device.",
};

/**
 * A start the owner denied in the machine's dialog: the kernel reports it in the device's
 * `hostServiceStarts`. Only the person asks again (a new prompt on the machine).
 */
export const START_DENIED: Blocked = {
  code: "start_denied",
  message: "The owner denied the start of the local agents service on the device.",
};

/** Whether the kernel saw the owner deny this plugin's start on the device at or after `since`. */
function deniedSince(device: PersonalDeviceView | undefined, since: Date | undefined): boolean {
  if (device === undefined || since === undefined) return false;
  return device.hostServiceStarts.some(
    (s) => s.service === SERVICE && s.state === "denied" && Date.parse(s.at) >= since.getTime(),
  );
}

/** How a start of the host service ended (see `startService`). */
type StartOutcome = { ok: true } | { refused: Blocked } | { error: unknown };

export function stepOfBlocked(b: Blocked, hostServices?: boolean | null): Step {
  switch (b.code) {
    case NOT_STARTED.code:
      return {
        text: text(
          "未启动：请在这台电脑上批准后重试。",
          "Not started: approve on this computer and try again.",
        ),
      };
    case START_DENIED.code:
      return {
        text: text(
          "已在这台电脑上拒绝启动：请在这台电脑上允许后重试。",
          "Denied on this computer: allow it there and try again.",
        ),
      };
    case "host_consent_missing":
      if (hostServices === true && b.reason === undefined)
        return {
          reviewDevice: true,
          text: text(
            "请打开设备详情，审核本地智能体的主机服务文件。若没有待审核请求，请返回此页重新检测。",
            "Open device details to review the local agent service files. If no request is pending, return here and check again.",
          ),
        };
      return b.reason === "unreadable"
        ? {
            text: text(
              "无法读取主机服务设置，请检查这台电脑上的设备设置。",
              "Cannot read the host service settings. Check the device settings on this computer.",
            ),
          }
        : STEP_DISABLED;
    case "capability_missing":
      return STEP_UPDATE_DEVICE;
    default: {
      // the plugin's copy for the code; a code without one (none is stored) gets the generic text
      const copy = REFUSAL_TEXT[b.code];
      return {
        text: copy
          ? text(copy.zh, copy.en)
          : text("设备拒绝了请求。", "The device refused the request."),
      };
    }
  }
}

/** The host shows the reason in a toast. */
const refuse = (t: Text) => ({ toast: t, tone: "error" }) as const;
const STARTING: Text = text(
  "正在启动，请在这台电脑上确认。",
  "Starting; confirm on this computer.",
);
const ROTATING: UiActionResult = { toast: RESTARTING, invalidate: [QUERY_DEVICES, QUERY_USAGE] };
const DONE: UiActionResult = { invalidate: [QUERY_DEVICES, QUERY_USAGE] };

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function singleId(input: unknown) {
  return record(input) &&
    Object.keys(input).length === 1 &&
    typeof input.deviceId === "string" &&
    input.deviceId.trim() !== ""
    ? input.deviceId
    : undefined;
}

export function createPage(deps: PageDeps) {
  const { store, deviceAccess, log } = deps;
  const now = deps.now ?? (() => new Date());
  const request = daemonRequest(deviceAccess);
  const refresher = createRefresher({
    store,
    deviceAccess,
    spec: deps.spec,
    log,
    now,
    ...(deps.backgroundWaitMs !== undefined && { waitMs: deps.backgroundWaitMs }),
  });

  const ownerOf = (a: { orgId: string; accountId: string }): Owner => ({
    orgId: a.orgId,
    accountId: a.accountId,
  });

  /** Check a detached start without asking the owner again. */
  async function settleStart(
    a: UiOrgQueryArgs,
    device: PersonalDeviceView,
    claimedAt: Date | undefined,
    expired: boolean,
  ): Promise<"running" | "denied" | "not_started" | "waiting"> {
    const owner = ownerOf(a);
    const deviceId = device.deviceId;
    if (!claimedAt) return "waiting";
    if (deniedSince(device, claimedAt)) {
      log.info("local-agents: a start was refused as denied on the device", {
        orgId: a.orgId,
        deviceId,
        code: START_DENIED.code,
        inferred: false,
      });
      await store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, START_DENIED);
      return "denied";
    }
    let reply: Awaited<ReturnType<typeof request>> | undefined;
    try {
      reply = await request(
        { person: a.person, deviceId },
        { op: "detect" },
        START_PROBE_TIMEOUT_MS,
        true,
      );
    } catch {
      // not running (or not reachable now): no answer yet
    }
    const agents = reply?.ok && "agents" in reply ? parseDetections(reply.agents) : null;
    if (agents !== null) {
      await store.saveDetect(owner, deviceId, agents, DETECT_FRESH_MS);
      await store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, null);
      return "running";
    }
    if (!expired) return "waiting";
    // An expired claim must not overwrite a confirmed start on a slow device.
    if (!startPending(device, claimedAt)) {
      await store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, null);
      return "running";
    }
    await store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, NOT_STARTED);
    return "not_started";
  }

  function quotaKinds(source: DiscoveryDevice, preferences: AddedAgent[]) {
    const at = now().getTime();
    return AGENT_TARGETS.map((t) => t.kind).filter((kind) => {
      const selected = selectAgent(source, kind, preferences, at);
      return selected.visible && selected.launchable;
    });
  }

  async function load(a: UiOrgQueryArgs) {
    const owner = ownerOf(a);
    const devices = await deviceAccess.personalDevices(owner);
    const ids = devices.map((d) => d.deviceId);
    const [preferences, usage, claimed] = await Promise.all([
      store.addedAgents(owner),
      a.query === QUERY_USAGE ? store.usage(owner, ids) : [],
      store.claimedWithin(owner, ids, STARTING_CLAIM, STARTING_GUARD_MS),
    ]);
    const [fresh, times] = await Promise.all([
      store.claimedWithin(owner, claimed, STARTING_CLAIM, START_DIALOG_MS),
      store.claimTimes(owner, claimed, STARTING_CLAIM),
    ]);
    await Promise.all(
      devices.map(async (d) => {
        if (!claimed.includes(d.deviceId) || restarting(d) || !d.online || d.hostServices !== true)
          return;
        await settleStart(a, d, times.get(d.deviceId), !fresh.includes(d.deviceId));
      }),
    );
    const sources = await refresher.snapshot(owner, devices);
    const rows = await Promise.all(
      sources.map(async (source) => {
        const kinds = a.query === QUERY_USAGE ? quotaKinds(source, preferences) : [];
        const result = await refresher.refreshIfDue(a, source, kinds, usage);
        return {
          source,
          rotating: restarting(source.device) || result.restarting,
          asked: result.asked,
        };
      }),
    );
    const asked = rows.some((r) => r.asked || r.rotating || setupState(r.source) === "waiting");
    return { rows, preferences, usage, asked };
  }

  function agentView(
    kind: AgentKind,
    source: DiscoveryDevice,
    preferences: AddedAgent[],
  ): AgentView {
    const { device, state } = source;
    const added = preferences.find((x) => x.deviceId === device.deviceId && x.kind === kind);
    const selected = selectAgent(source, kind, preferences, now().getTime());
    const detect = selected.detected;
    const blocked = state?.blocked ?? null;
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
    if (detect) {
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

  async function devicesQuery(a: UiOrgQueryArgs): Promise<DevicesResult> {
    const { rows, preferences, asked } = await load(a);
    const out: DeviceView[] = rows.map(({ source, rotating }) => {
      const { device: d, state } = source;
      const blocked = state?.blocked ?? null;
      const kinds = AGENT_TARGETS.map((t) => t.kind).filter(
        (kind) =>
          d.online ||
          preferences.some((p) => p.deviceId === d.deviceId && p.kind === kind) ||
          state?.detect?.some((x) => x.kind === kind && x.installed),
      );
      const start = d.hostServiceStarts.find((s) => s.service === SERVICE);
      const view: DeviceView = {
        deviceId: d.deviceId,
        name: d.name,
        online: d.online,
        lastSeenAt: d.lastSeenAt ?? null,
        serviceVersion: start?.version ?? null,
        setupState: rotating ? "restarting" : setupState(source),
        agents: kinds.map((kind) => agentView(kind, source, preferences)),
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

  async function usageQuery(a: UiOrgQueryArgs): Promise<UsageResult> {
    const { rows, usage, asked, preferences } = await load(a);
    const out: UsageView[] = [];
    for (const row of usage) {
      const source = rows.find((r) => r.source.device.deviceId === row.deviceId)?.source;
      if (!source?.device.online) continue;
      // Keep the previous report and its age during a recheck. Only fresh,
      // launchable tools trigger a new quota probe.
      const selected = selectAgent(source, row.kind, preferences, now().getTime());
      if (!selected.visible || readiness(selected.detected) === false) continue;
      const base = {
        deviceId: row.deviceId,
        kind: row.kind,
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

  // ---- actions ----

  /** The person's device, or undefined when it is not one of their personal devices. */
  const deviceOf = async (a: UiOrgActionArgs | UiOrgQueryArgs, deviceId: string) => {
    const matches = (await deviceAccess.personalDevices(ownerOf(a))).filter(
      (d) => d.deviceId === deviceId,
    );
    return matches.length === 1 ? matches[0] : undefined;
  };

  async function setupStatus(a: UiOrgQueryArgs): Promise<SetupResult> {
    const id = singleId(a.params);
    if (!id) return { state: "unknown" };
    const device = await deviceOf(a, id);
    if (!device) return { state: "unknown" };
    const [source] = await refresher.snapshot(ownerOf(a), [device]);
    return { state: source ? setupState(source) : "unknown", name: device.name };
  }

  /** Only explicit setup can start a service. A detached call keeps its claim
   * until a terminal outcome or a management read settles it. */
  async function startService(
    a: UiOrgActionArgs,
    deviceId: string,
  ): Promise<StartOutcome | undefined> {
    const owner = ownerOf(a);
    const scope = { person: a.person, deviceId };
    const spec = await deps.spec();
    // another start of this device is in flight (its holder records the outcome): answer
    // "starting" without a second ensure, which could ask the owner again
    if (!(await store.claimRefresh(owner, deviceId, STARTING_CLAIM, STARTING_GUARD_MS)))
      return undefined;
    // Explicit retry supersedes a cached refusal. The claim gates passive reads.
    const claimedAt = (await store.claimTimes(owner, [deviceId], STARTING_CLAIM)).get(deviceId);
    if (!claimedAt) return undefined;
    const [prior] = await store.deviceStates(owner, [deviceId]);
    if (prior?.blocked) await store.saveBlocked(owner, deviceId, null);
    let detached = false;
    // a consent refusal without a reason is a denial in the dialog when the kernel saw one since
    // this start's claim (a disabled or unreadable machine setting comes with its reason)
    const deniedNow = async (refused: Blocked) => {
      if (refused.code !== "host_consent_missing" || refused.reason !== undefined) return false;
      try {
        return deniedSince(await deviceOf(a, deviceId), claimedAt);
      } catch {
        return false;
      }
    };
    const running = (async (): Promise<StartOutcome> => {
      try {
        // the one use of the person handle: the kernel checks it at entry only
        await deviceAccess.ensureHostService(scope, spec);
      } catch (e) {
        const found = refusalOf(e);
        if (found === null) return { error: e };
        const inferred = await deniedNow(found);
        // told apart from a denial the page read observed (settleStart): this one is inferred from
        // a reasonless consent refusal plus the kernel's record
        if (inferred)
          log.info("local-agents: a start was refused as denied on the device", {
            orgId: a.orgId,
            deviceId,
            code: START_DENIED.code,
            inferred: true,
          });
        return { refused: inferred ? START_DENIED : found };
      }

      return { ok: true };
    })()
      .catch((error: unknown): StartOutcome => ({ error }))
      .then(async (out) => {
        // only the holder releases. A start cut after the action answered (an isolated person
        // handle ends with its invocation; the kernel's start goes on) keeps the claim: the
        // page's reads settle it (settleStart), so a late allow shows as running
        if ("error" in out && detached) {
          log.info("local-agents: a start outlived the action; the page waits for its outcome", {
            orgId: a.orgId,
            deviceId,
            err: out.error instanceof Error ? out.error.message : String(out.error),
          });
          return out;
        }
        const block = "refused" in out ? out.refused : null;
        await store.finishClaim(owner, deviceId, STARTING_CLAIM, claimedAt, block);
        return out;
      });
    const wait = deps.startWaitMs ?? START_WAIT_MS;
    const out = await within(running, wait, a.signal);
    if (out === undefined) detached = true;
    return out;
  }

  async function setup(a: UiOrgActionArgs, deviceId: string): Promise<UiActionResult> {
    const device = await deviceOf(a, deviceId);
    if (!device) return refuse(NOT_YOUR_DEVICE);
    const owner = ownerOf(a);
    const [source] = await refresher.snapshot(owner, [device]);
    if (!source) return refuse(NOT_YOUR_DEVICE);
    const state = setupState(source);
    const invalidate = [QUERY_SETUP_STATUS];
    if (state === "unknown") return refuse(device.online ? STEP_DISABLED.text : OFFLINE);
    if (state === "restarting") return { toast: RESTARTING, invalidate };
    if (state === "waiting") return { toast: STARTING, invalidate };
    if (state === "running") return { invalidate };
    // A detached attempt may already have a terminal denial. Settle before retrying.
    if (state === "blocked") {
      const since = (await store.claimTimes(owner, [deviceId], STARTING_CLAIM)).get(deviceId);
      if (since && deniedSince(device, since))
        await store.finishClaim(owner, deviceId, STARTING_CLAIM, since, START_DENIED);
    }
    const result = await startService(a, deviceId);
    if (!result) return { toast: STARTING, invalidate };
    if ("refused" in result)
      return { ...refuse(stepOfBlocked(result.refused, device.hostServices).text), invalidate };
    if ("error" in result) {
      if (isRestarting(result.error)) return { toast: RESTARTING, invalidate };
      return { ...refuse(UNREACHABLE), invalidate };
    }
    return { invalidate };
  }

  async function preferences(
    a: UiOrgActionArgs,
    p: Record<string, unknown>,
    deviceId: string,
    kind: AgentKind,
  ): Promise<UiActionResult> {
    const device = await deviceOf(a, deviceId);
    if (!device) return refuse(NOT_YOUR_DEVICE);
    const owner = ownerOf(a);
    const [source] = await refresher.snapshot(owner, [device]);
    const saved = await store.addedAgent(owner, deviceId, kind);
    if (!source) return refuse(NOT_YOUR_DEVICE);
    const selected = selectAgent(source, kind, saved ? [saved] : [], now().getTime());
    const invalid = refuse(
      text(
        "请刷新页面后选择设备提供的选项。",
        "Reload the page and select an option offered by the device.",
      ),
    );
    if (!saved && !selected.detected?.installed) return invalid;
    if (a.actionId === ACTION_SET_SHOW_IN_PICKER) {
      if (typeof p.showInPicker !== "boolean") return invalid;
      await store.setShowInPicker(owner, deviceId, kind, p.showInPicker);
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
    await store.setDefaults(owner, deviceId, kind, defaults);
    return DONE;
  }

  async function refreshDevice(a: UiOrgActionArgs, source: DiscoveryDevice) {
    if (!canDetect(source)) return;
    const owner = ownerOf(a);
    const { device } = source;
    const scope = { person: a.person, deviceId: device.deviceId };
    const reply = await request(scope, { op: "detect" }, PROBE_TIMEOUT_MS, true);
    const agents = reply.ok && "agents" in reply ? parseDetections(reply.agents) : null;
    if (!agents) return;
    await store.saveDetect(owner, device.deviceId, agents, DETECT_FRESH_MS);
    const [updated] = await refresher.snapshot(owner, [device]);
    if (!updated) return;
    const kinds = quotaKinds(updated, await store.addedAgents(owner));
    await Promise.all(
      kinds.map(async (kind) => {
        const reply = await request(scope, { op: "usage", kind }, PROBE_TIMEOUT_MS, true);
        if (!reply.ok) return;
        const report: UsageReport = ("usage" in reply ? parseUsageReport(reply.usage) : null) ?? {
          unsupported: true,
          reason: "The device sent no usage report.",
        };
        await store.saveUsage(owner, device.deviceId, kind, report, usageHint(report));
      }),
    );
  }

  async function refreshUsage(a: UiOrgActionArgs, deviceId?: string) {
    const owner = ownerOf(a);
    const devices = await deviceAccess.personalDevices(owner);
    const targets =
      deviceId === undefined ? devices : devices.filter((d) => d.deviceId === deviceId);
    if (deviceId !== undefined && targets.length !== 1) return refuse(NOT_YOUR_DEVICE);
    if (deviceId !== undefined && !targets[0]?.online) return refuse(OFFLINE);
    const sources = await refresher.snapshot(owner, targets);
    const results = await Promise.allSettled(sources.map((s) => refreshDevice(a, s)));
    if (
      targets.some(restarting) ||
      results.some((r) => r.status === "rejected" && isRestarting(r.reason))
    )
      return ROTATING;
    if (results.some((r) => r.status === "rejected")) return refuse(UNREACHABLE);
    return DONE;
  }

  return {
    query(a: UiOrgQueryArgs): Promise<JsonValue> {
      switch (a.query) {
        case QUERY_SETUP_STATUS:
          return setupStatus(a);
        case QUERY_DEVICES:
          return devicesQuery(a) as unknown as Promise<JsonValue>;
        case QUERY_USAGE:
          return usageQuery(a) as unknown as Promise<JsonValue>;
        default:
          throw new Error(`local-agents: unknown query ${a.query}`);
      }
    },

    async action(a: UiOrgActionArgs): Promise<UiActionResult> {
      const p = a.payload;
      const malformed = refuse(
        text(
          "无法完成这个操作，请刷新页面后重试。",
          "This could not be done. Reload the page and try again.",
        ),
      );
      if (!record(p)) return malformed;
      if (a.actionId === ACTION_REFRESH_USAGE && Object.keys(p).length === 0)
        return refreshUsage(a);
      const id = singleId(p);
      if (a.actionId === ACTION_SETUP) return id ? setup(a, id) : malformed;
      if (a.actionId === ACTION_REFRESH_USAGE) return id ? refreshUsage(a, id) : malformed;
      if (
        typeof p.deviceId !== "string" ||
        !p.deviceId ||
        typeof p.kind !== "string" ||
        !isKind(p.kind)
      )
        return malformed;
      if (a.actionId !== ACTION_SET_DEFAULTS && a.actionId !== ACTION_SET_SHOW_IN_PICKER)
        return malformed;
      return preferences(a, p, p.deviceId, p.kind);
    },
  };
}

/** Registers the page's `ctx.ui.query` and `ctx.ui.action` handlers (in `setup`). */
export function registerPage(
  ctx: ExtensionContext,
  store: Store,
  spec: () => Promise<DeviceServiceSpec>,
): void {
  const page = createPage({ store, deviceAccess: ctx.deviceAccess, spec, log: ctx.log });
  ctx.ui.query(PAGE, async (args) => {
    if (args.scope === "platform") throw new Error("local-agents: the page is org-scoped");
    return page.query(args);
  });
  ctx.ui.action(PAGE, async (args) => {
    if (args.scope === "platform") throw new Error("local-agents: the page is org-scoped");
    return page.action(args);
  });
}
