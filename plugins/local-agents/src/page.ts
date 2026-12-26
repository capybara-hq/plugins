import { effortsFor } from "./efforts.js";
import { INSTALL, LOGIN_COMMAND, UPGRADE_COMMAND } from "./guidance.js";
// The local agents page (`org.page` component "agents"): the server half. Queries read the
// caches the daemon's device events fill (store, mirror.ts) and ask for background refreshes;
// actions add, remove and configure the person's agents per personal device. Everything is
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
  bounded,
  daemonRequest,
  isRestarting,
  REFUSAL_TEXT,
  refusalOf,
  restarting,
  within,
} from "./device-link.js";
import { DETECT_FRESH_MS, parseDetections, parseUsageReport, usageHint } from "./mirror.js";
import {
  ACTION_ADD,
  ACTION_REFRESH_USAGE,
  ACTION_REMOVE,
  ACTION_SET_DEFAULTS,
  ACTION_SET_SHOW_IN_PICKER,
  type AgentView,
  type DevicesResult,
  type DeviceView,
  PAGE,
  QUERY_DEVICES,
  QUERY_USAGE,
  RESTARTING,
  type Step,
  type Text,
  type UsageResult,
  type UsageView,
} from "./page-types.js";
import { createRefresher } from "./refresh.js";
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
  "设备已离线，请先让它连接上线，再添加。",
  "The device is offline. Connect it, then add the agent.",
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
  /** Total wait for Add before reserving time for the write and response. */
  addWaitMs?: number;
}

/** How long an action waits for the host service to start before it answers "starting". */
export const START_WAIT_MS = 3_000;
/**
 * The claim that marks a start in flight, and how long it counts: the kernel allows a person
 * scope 120 s, and the machine's dialog 90 s of them.
 */
const STARTING_CLAIM = "starting";
const STARTING_GUARD_MS = 120_000;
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

/** A refusal that holds the agents back until the person acts (the add is kept as pending). */
const isPending = (code: string) => code === "host_consent_missing" || code === START_DENIED.code;

/** An action refused with the fix: the host shows the toast, and nothing is invalidated. */
const refuse = (t: Text) => ({ toast: t, tone: "error" }) as const;
const stepText = (s: Step): Text => ({
  zh: s.command === undefined ? s.text.zh : `${s.text.zh} ${s.command}`,
  en: s.command === undefined ? s.text.en : `${s.text.en} ${s.command}`,
});
const STARTING: Text = text(
  "正在启动，请在这台电脑上确认。",
  "Starting; confirm on this computer.",
);
const ROTATING: UiActionResult = { toast: RESTARTING, invalidate: [QUERY_DEVICES, QUERY_USAGE] };
const DONE: UiActionResult = { invalidate: [QUERY_DEVICES, QUERY_USAGE] };

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** The string fields of an action payload; undefined when the payload is not an object. */
function fields(payload: unknown): Record<string, unknown> | undefined {
  return record(payload) ? payload : undefined;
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

  /**
   * A start still claimed (`starting`, taken at `claimedAt`): denied when the kernel saw the
   * owner deny it since, the running service when it answers (asked with `ifRunning`, so nothing
   * starts and the owner is not asked), else still waiting, or past {@link START_DIALOG_MS}
   * (`expired`) not started.
   */
  async function settleStart(
    a: UiOrgQueryArgs,
    device: PersonalDeviceView,
    claimedAt: Date | undefined,
    expired: boolean,
  ): Promise<"running" | "denied" | "not_started" | "waiting"> {
    const owner = ownerOf(a);
    const deviceId = device.deviceId;
    if (deniedSince(device, claimedAt)) {
      log.info("local-agents: a start was refused as denied on the device", {
        orgId: a.orgId,
        deviceId,
        code: START_DENIED.code,
        inferred: false,
      });
      await store.saveBlocked(owner, deviceId, START_DENIED);
      await store.releaseClaim(owner, deviceId, STARTING_CLAIM);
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
      await store.saveBlocked(owner, deviceId, null);
      await store.releaseClaim(owner, deviceId, STARTING_CLAIM);
      return "running";
    }
    if (!expired) return "waiting";
    await store.saveBlocked(owner, deviceId, NOT_STARTED);
    await store.releaseClaim(owner, deviceId, STARTING_CLAIM);
    return "not_started";
  }

  /**
   * Everything a query reads, after starting the background work that is due (waited for at most
   * a short bounded time: a query answers from the cache, never after a service start).
   */
  async function load(a: UiOrgQueryArgs) {
    const owner = ownerOf(a);
    const [devices, added] = await Promise.all([
      deviceAccess.personalDevices(owner),
      store.addedAgents(owner),
    ]);
    const ids = devices.map((d) => d.deviceId);
    const [states0, usage] = await Promise.all([
      store.deviceStates(owner, ids),
      store.usage(owner, ids),
    ]);
    const claimed = await store.claimedWithin(owner, ids, STARTING_CLAIM, STARTING_GUARD_MS);
    const [fresh, claimedAt] = await Promise.all([
      store.claimedWithin(owner, claimed, STARTING_CLAIM, START_DIALOG_MS),
      store.claimTimes(owner, claimed, STARTING_CLAIM),
    ]);
    const starting: string[] = [];
    let settled = false;
    await Promise.all(
      claimed.map(async (deviceId) => {
        const device = devices.find((d) => d.deviceId === deviceId);
        if (device === undefined) return;
        const outcome = await settleStart(
          a,
          device,
          claimedAt.get(deviceId),
          !fresh.includes(deviceId),
        );
        if (outcome === "waiting") starting.push(deviceId);
        else settled = true;
      }),
    );
    // a settled start changed what the caches hold: read them again below
    if (settled) states0.splice(0, states0.length, ...(await store.deviceStates(owner, ids)));
    const rotating = new Set(devices.filter(restarting).map((d) => d.deviceId));
    let asked = starting.length > 0 || rotating.size > 0;
    const blockedBy = new Map<string, Blocked | null>();
    await Promise.all(
      devices.map(async (d) => {
        // a start waits for the owner's dialog: another ensure now could ask the owner again
        if (rotating.has(d.deviceId)) return;
        if (starting.includes(d.deviceId)) {
          blockedBy.set(
            d.deviceId,
            states0.find((s) => s.deviceId === d.deviceId)?.blocked ?? null,
          );
          return;
        }
        const kinds = added.filter((x) => x.deviceId === d.deviceId).map((x) => x.kind);
        const r = await refresher.refreshIfDue(
          a,
          d,
          states0.find((s) => s.deviceId === d.deviceId),
          kinds,
          usage,
        );
        if (r.restarting) rotating.add(d.deviceId);
        blockedBy.set(d.deviceId, r.blocked);
        asked ||= r.asked;
      }),
    );
    return { owner, devices, added, states: states0, usage, blockedBy, asked, starting, rotating };
  }

  function agentView(
    kind: AgentKind,
    device: PersonalDeviceView,
    added: AddedAgent | undefined,
    detect: AgentDetection | undefined,
    blocked: Blocked | null,
  ): AgentView {
    const modes = (detect?.modes ?? []).map((m) => {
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
      status: "not_added",
      found: detect === undefined ? null : detect.installed,
      defaultMode: localAgentModePolicy(kind, "person").mode,
      showInPicker: added?.showInPicker ?? true,
      defaults: { ...added?.defaults },
      models: detect?.models ?? [],
      efforts: detect?.efforts ?? [],
      modes,
    };
    if (detect) {
      if (
        view.defaults.effort &&
        !effortsFor(detect, view.defaults.model).includes(view.defaults.effort)
      )
        delete view.defaults.effort;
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
    if (!device.online) return { ...view, status: "unknown" };
    if (detect?.installed && !detect.outdated) {
      if (detect.loggedIn === null) {
        const command = kind === "qwen" ? "qwen → /auth" : LOGIN_COMMAND[kind];
        view.loginHint = text(
          `无法确认登录状态。你可以先启动，如需登录，请在终端使用 ${command}。`,
          `Could not verify login. You can start now. If needed, sign in from a terminal with ${command}.`,
        );
      }
    }
    if (added === undefined) {
      if (detect) {
        const step = fixFor(kind, detect);
        if (step) view.step = step;
      }
      return view;
    }
    if (blocked !== null)
      return { ...view, status: "pending", step: stepOfBlocked(blocked, device.hostServices) };
    if (device.hostServices !== true) return { ...view, status: "pending", step: STEP_DISABLED };
    // nothing known yet (the consent, or what is installed): checking, with no step to take
    if (detect === undefined) return { ...view, status: "unknown" };
    const fix = fixFor(kind, detect);
    if (fix !== undefined) return { ...view, status: "pending", step: fix };
    return { ...view, status: "ready" };
  }

  async function devicesQuery(a: UiOrgQueryArgs): Promise<DevicesResult> {
    const { devices, added, states, blockedBy, asked, starting, rotating } = await load(a);
    const out: DeviceView[] = devices.map((d) => {
      const state = states.find((s) => s.deviceId === d.deviceId);
      const blocked = blockedBy.get(d.deviceId) ?? null;
      const mine = added.filter((x) => x.deviceId === d.deviceId);
      // an offline device shows one message; what was added there stays removable
      const kinds = d.online ? AGENT_TARGETS.map((t) => t.kind) : mine.map((x) => x.kind);
      const start = d.hostServiceStarts.find((s) => s.service === SERVICE);
      const view: DeviceView = {
        deviceId: d.deviceId,
        name: d.name,
        online: d.online,
        lastSeenAt: d.lastSeenAt ?? null,
        serviceVersion: start?.version ?? null,
        agents: kinds.map((kind) =>
          agentView(
            kind,
            d,
            mine.find((x) => x.kind === kind),
            state?.detect?.find((x) => x.kind === kind),
            d.online ? blocked : null,
          ),
        ),
      };
      if (start) view.serviceState = start.state;
      if (rotating.has(d.deviceId)) {
        view.restarting = true;
        for (const agent of view.agents) {
          delete agent.step;
          if (agent.status !== "not_added") agent.status = "unknown";
        }
        return view;
      }
      if (starting.includes(d.deviceId)) view.starting = true;
      if (d.online && blocked !== null) view.step = stepOfBlocked(blocked, d.hostServices);
      else if (d.online && d.hostServices !== true) view.step = STEP_DISABLED;
      return view;
    });
    return { devices: out, refreshing: asked };
  }

  async function usageQuery(a: UiOrgQueryArgs): Promise<UsageResult> {
    const { devices, added, usage, asked } = await load(a);
    const online = new Set(devices.filter((d) => d.online).map((d) => d.deviceId));
    const out: UsageView[] = [];
    for (const x of added) {
      if (!online.has(x.deviceId)) continue;
      const row = usage.find((u) => u.deviceId === x.deviceId && u.kind === x.kind);
      if (row === undefined) continue;
      const base = { deviceId: x.deviceId, kind: x.kind, fetchedAt: row.fetchedAt.toISOString() };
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
  const deviceOf = async (a: UiOrgActionArgs, deviceId: string) =>
    (await deviceAccess.personalDevices(ownerOf(a))).find((d) => d.deviceId === deviceId);

  /** Asks the daemon for its detect result now and keeps it as the device's cache. */
  async function detectNow(
    a: UiOrgActionArgs,
    deviceId: string,
    budgetMs?: number,
  ): Promise<AgentDetection[] | string> {
    if (budgetMs !== undefined && budgetMs <= 0) throw new Error("Add scan budget exhausted.");
    const probe = request({ person: a.person, deviceId }, { op: "detect" }, PROBE_TIMEOUT_MS);
    // Bound only the read. A late reply must never overwrite a newer device report.
    const reply =
      budgetMs === undefined
        ? await probe
        : await bounded(probe, budgetMs, a.signal, "Device scan");
    if (!reply.ok) return reply.error;
    const agents = "agents" in reply ? parseDetections(reply.agents) : null;
    if (agents === null) return "The device sent no detect result.";
    await store.saveDetect(ownerOf(a), deviceId, agents, DETECT_FRESH_MS);
    return agents;
  }

  /**
   * Starts the host service of the device and waits for it at most {@link START_WAIT_MS}: the
   * outcome, or undefined while it is still starting (it waits for the owner's dialog on the
   * machine, up to 90 s, and a page action ends after 5 s). The start is made while the person
   * handle is live, here; the work that goes on after the action returned never touches the
   * handle again, catches everything, and records the outcome (`saveBlocked`), which the page's
   * next read shows; the claim `starting` makes those reads poll until it is over.
   */
  async function startService(
    a: UiOrgActionArgs,
    deviceId: string,
    deadline?: number,
  ): Promise<StartOutcome | undefined> {
    const owner = ownerOf(a);
    const scope = { person: a.person, deviceId };
    const spec = await deps.spec();
    // another start of this device is in flight (its holder records the outcome): answer
    // "starting" without a second ensure, which could ask the owner again
    if (!(await store.claimRefresh(owner, deviceId, STARTING_CLAIM, STARTING_GUARD_MS)))
      return undefined;
    // a new start asked by the person: an earlier "not started" or "denied" no longer applies
    const [prior] = await store.deviceStates(owner, [deviceId]);
    const priorCode = prior?.blocked?.code;
    if (priorCode === NOT_STARTED.code || priorCode === START_DENIED.code)
      await store.saveBlocked(owner, deviceId, null);
    let detached = false;
    const record = (blocked: Blocked | null) =>
      store.saveBlocked(owner, deviceId, blocked).catch((e: unknown) =>
        log.warn("local-agents: the outcome of a start was not saved", {
          orgId: a.orgId,
          deviceId,
          err: e instanceof Error ? e.message : String(e),
        }),
      );
    // a consent refusal without a reason is a denial in the dialog when the kernel saw one since
    // this start's claim (a disabled or unreadable machine setting comes with its reason)
    const deniedNow = async (refused: Blocked) => {
      if (refused.code !== "host_consent_missing" || refused.reason !== undefined) return false;
      try {
        const [device, since] = await Promise.all([
          deviceOf(a, deviceId),
          store.claimTimes(owner, [deviceId], STARTING_CLAIM),
        ]);
        return deniedSince(device, since.get(deviceId));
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
        const refused = inferred ? START_DENIED : found;
        await record(refused);
        return { refused };
      }
      await record(null);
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
        await store.releaseClaim(owner, deviceId, STARTING_CLAIM).catch(() => undefined);
        return out;
      });
    const wait = deps.startWaitMs ?? START_WAIT_MS;
    const out = await within(
      running,
      deadline === undefined ? wait : Math.min(wait, deadline - now().getTime()),
      a.signal,
    );
    if (out === undefined) detached = true;
    return out;
  }

  async function add(
    a: UiOrgActionArgs,
    deviceId: string,
    selection: AgentKind[],
  ): Promise<UiActionResult> {
    // The kernel allows five seconds for the entire action, including service startup.
    const deadline = now().getTime() + (deps.addWaitMs ?? 4_000);
    const owner = ownerOf(a);
    const device = await deviceOf(a, deviceId);
    if (device === undefined) return refuse(NOT_YOUR_DEVICE);
    const existing = (await store.addedAgents(owner)).filter((row) => row.deviceId === deviceId);
    const kinds = selection.filter((kind) => !existing.some((row) => row.kind === kind));
    if (!kinds.length) return DONE;
    if (restarting(device)) return ROTATING;
    if (!device.online) return refuse(OFFLINE);
    // the owner refused host services: kept as pending until they enable them on the machine
    if (device.hostServices !== true) {
      await store.addAgent(owner, deviceId, kinds);
      return DONE;
    }
    const started = await startService(a, deviceId, deadline);
    if (started === undefined) {
      // still waiting for the owner on the machine: added as pending, the page shows the rest
      await store.addAgent(owner, deviceId, kinds);
      return { toast: STARTING, invalidate: [QUERY_DEVICES, QUERY_USAGE] };
    }
    if ("refused" in started) {
      const refused = started.refused;
      if (isPending(refused.code)) {
        // consent: added as pending with the step; ready once the owner allows it
        await store.addAgent(owner, deviceId, kinds);
        return DONE;
      }
      // refused with its own fix: an old or non-macOS capybara-device, or the code's own copy
      return refuse(stepText(stepOfBlocked(refused, device.hostServices)));
    }
    if ("error" in started) {
      if (isRestarting(started.error)) return ROTATING;
      log.warn("local-agents: the device's service did not start for an add", {
        orgId: a.orgId,
        deviceId,
        err: started.error instanceof Error ? started.error.message : String(started.error),
      });
      return refuse(UNREACHABLE);
    }
    let detected: AgentDetection[] | string;
    try {
      const [state] = await store.deviceStates(owner, [deviceId]);
      const at = now().getTime();
      if (state?.detect && state.detectExpiresAt && state.detectExpiresAt.getTime() > at) {
        detected = state.detect;
      } else {
        detected = await detectNow(a, deviceId, deadline - at);
      }
    } catch (e) {
      if (isRestarting(e)) return ROTATING;
      log.warn("local-agents: detect failed for an add", {
        orgId: a.orgId,
        deviceId,
        err: e instanceof Error ? e.message : String(e),
      });
      return refuse(
        text(
          "未能完成设备检测。请重新加载页面，等检测完成后再添加。",
          "The device scan did not finish. Reload the page and wait for detection before adding again.",
        ),
      );
    }
    if (typeof detected === "string") return refuse(text(`设备返回：${detected}`, detected));
    for (const kind of kinds) {
      const d = detected.find((x) => x.kind === kind);
      if (d === undefined) return refuse(INSTALL[kind].text);
      const fix = fixFor(kind, d);
      if (fix !== undefined) return refuse(stepText(fix));
    }
    await store.addAgent(owner, deviceId, kinds);
    return DONE;
  }

  async function setDefaults(
    a: UiOrgActionArgs,
    deviceId: string,
    kind: AgentKind,
    p: Record<string, unknown>,
  ): Promise<UiActionResult> {
    const owner = ownerOf(a);
    const added = await store.addedAgent(owner, deviceId, kind);
    if (added === undefined) return refuse(text("先添加这个智能体。", "Add this agent first."));
    const state = (await store.deviceStates(owner, [deviceId]))[0];
    const d = state?.detect?.find((x) => x.kind === kind);
    const defaults: AgentDefaults = {};
    for (const key of ["model", "effort", "mode"] as const) {
      const v = p[key];
      if (v === undefined || v === null || v === "") continue;
      if (key === "model" && v === added.defaults.model) {
        defaults.model = added.defaults.model;
        continue;
      }
      if (d === undefined)
        return refuse(
          text(
            "设备还没有上报这个智能体的选项，请稍后再试。",
            "The device has not reported this agent's options yet. Try again in a moment.",
          ),
        );
      const allowed =
        key === "effort"
          ? effortsFor(d, defaults.model)
          : key === "model"
            ? d.models.map((m) => m.id)
            : d.modes.map((m) => m.id);
      if (typeof v !== "string" || !allowed.includes(v))
        return refuse(
          text(
            "这个选项不在设备报告的范围内，请刷新页面后重试。",
            `That ${key} is not one the device offers. Reload the page and try again.`,
          ),
        );
      defaults[key] = v;
    }
    await store.setDefaults(owner, deviceId, kind, defaults);
    return DONE;
  }

  /** Refreshes detect and the usage of the device's added agents now (the buttons always do). */
  async function refreshDevice(
    a: UiOrgActionArgs,
    device: PersonalDeviceView,
  ): Promise<"done" | "starting"> {
    const owner = ownerOf(a);
    const scope = { person: a.person, deviceId: device.deviceId };
    const started = await startService(a, device.deviceId);
    if (started === undefined) return "starting";
    if ("refused" in started) return "done";
    if ("error" in started) throw started.error;
    const kinds = (await store.addedAgents(owner))
      .filter((x) => x.deviceId === device.deviceId)
      .map((x) => x.kind);
    await Promise.all([
      detectNow(a, device.deviceId),
      ...kinds.map(async (kind) => {
        const reply = await request(scope, { op: "usage", kind }, PROBE_TIMEOUT_MS);
        if (!reply.ok) {
          log.warn("local-agents: the device refused a usage probe", {
            orgId: a.orgId,
            deviceId: device.deviceId,
            kind,
            error: reply.error,
          });
          return;
        }
        const report: UsageReport = ("usage" in reply ? parseUsageReport(reply.usage) : null) ?? {
          unsupported: true,
          reason: "The device sent no usage report.",
        };
        await store.saveUsage(owner, device.deviceId, kind, report, usageHint(report));
      }),
    ]);
    return "done";
  }

  async function refreshUsage(a: UiOrgActionArgs, deviceId: unknown): Promise<UiActionResult> {
    const devices = await deviceAccess.personalDevices(ownerOf(a));
    const targets =
      typeof deviceId === "string" ? devices.filter((d) => d.deviceId === deviceId) : devices;
    if (typeof deviceId === "string" && targets.length === 0) return refuse(NOT_YOUR_DEVICE);
    const online = targets.filter((d) => d.online && !restarting(d));
    if (!online.length && targets.some(restarting)) return ROTATING;
    if (typeof deviceId === "string" && online.length === 0)
      return refuse(
        text(
          "设备已离线，连接上线后才能刷新用量。",
          "The device is offline. Connect it to refresh usage.",
        ),
      );
    const results = await Promise.allSettled(online.map((d) => refreshDevice(a, d)));
    if (
      targets.some(restarting) ||
      results.some((r) => r.status === "rejected" && isRestarting(r.reason))
    )
      return ROTATING;
    const starting = results.some((r) => r.status === "fulfilled" && r.value === "starting");
    for (const r of results)
      if (r.status === "rejected")
        log.warn("local-agents: a usage refresh failed", {
          orgId: a.orgId,
          err: r.reason instanceof Error ? r.reason.message : String(r.reason),
        });
    return starting ? { toast: STARTING, invalidate: [QUERY_DEVICES, QUERY_USAGE] } : DONE;
  }

  return {
    query(a: UiOrgQueryArgs): Promise<JsonValue> {
      switch (a.query) {
        case QUERY_DEVICES:
          return devicesQuery(a) as unknown as Promise<JsonValue>;
        case QUERY_USAGE:
          return usageQuery(a) as unknown as Promise<JsonValue>;
        default:
          throw new Error(`local-agents: unknown query ${a.query}`);
      }
    },

    async action(a: UiOrgActionArgs): Promise<UiActionResult> {
      const p = fields(a.payload);
      const malformed = refuse(
        text(
          "无法完成这个操作，请刷新页面后重试。",
          "This could not be done. Reload the page and try again.",
        ),
      );
      if (a.actionId === ACTION_REFRESH_USAGE) return refreshUsage(a, p?.deviceId);
      if (a.actionId === ACTION_ADD && p?.kinds !== undefined) {
        const kinds = p.kinds;
        if (
          typeof p.deviceId !== "string" ||
          !p.deviceId ||
          !Array.isArray(kinds) ||
          !kinds.length ||
          kinds.length > AGENT_TARGETS.length ||
          !kinds.every((k): k is AgentKind => typeof k === "string" && isKind(k)) ||
          new Set(kinds).size !== kinds.length
        )
          return malformed;
        return add(a, p.deviceId, kinds);
      }
      if (
        p === undefined ||
        typeof p.deviceId !== "string" ||
        p.deviceId === "" ||
        typeof p.kind !== "string" ||
        !isKind(p.kind)
      )
        return malformed;
      const { deviceId, kind } = p as { deviceId: string; kind: AgentKind };
      switch (a.actionId) {
        case ACTION_ADD:
          return add(a, deviceId, [kind]);
        case ACTION_REMOVE:
          await store.removeAgent(ownerOf(a), deviceId, kind);
          return DONE;
        case ACTION_SET_SHOW_IN_PICKER:
          if (typeof p.showInPicker !== "boolean") return malformed;
          if (!(await store.setShowInPicker(ownerOf(a), deviceId, kind, p.showInPicker)))
            return refuse(text("先添加这个智能体。", "Add this agent first."));
          return DONE;
        case ACTION_SET_DEFAULTS:
          return setDefaults(a, deviceId, kind, p);
        default:
          throw new Error(`local-agents: unknown action ${a.actionId}`);
      }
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
