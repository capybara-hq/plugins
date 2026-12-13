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
import type { AgentDetection, AgentKind, UsageReport } from "../daemon/protocol.js";
import { needsSignature } from "../daemon/protocol.js";
import { daemonRequest, refusalOf, within } from "./device-link.js";
import { DETECT_FRESH_MS, parseDetections, parseUsageReport, usageHint } from "./mirror.js";
import {
  ACTION_ADD,
  ACTION_REFRESH_USAGE,
  ACTION_REMOVE,
  ACTION_SET_DEFAULTS,
  type AgentView,
  type DevicesResult,
  type DeviceView,
  PAGE,
  QUERY_DEVICES,
  QUERY_USAGE,
  type Step,
  type Text,
  type UsageResult,
  type UsageView,
} from "./page-types.js";
import { createRefresher } from "./refresh.js";
import type { AgentDefaults, Blocked, Owner, Store } from "./store.js";
import { AGENT_TARGETS, isKind, labelOf } from "./target.js";

/** The daemon's answer to a probe the person waits for (agy's usage takes 4–8 s). */
const PROBE_TIMEOUT_MS = 30_000;

const text = (zh: string, en: string): Text => ({ zh, en });

/** The machine asks its owner in a dialog; a machine without a display lists it as a prompt. */
const STEP_DIALOG: Step = {
  text: text(
    "请在这台电脑弹出的对话框中允许本地智能体。没有图形界面的电脑上运行 capybara-device prompts list。",
    "Allow local agents in the dialog on this computer. On a computer without a display, run capybara-device prompts list.",
  ),
};

/** The device program is too old for host services, or the machine is not a Mac. */
const STEP_UPDATE_DEVICE: Step = {
  text: text(
    "这台设备上的 capybara-device 不支持本地智能体：需要 macOS 上的 capybara-device 0.1.0-rc.57 或更新版本。请在这台电脑上更新 capybara-device，然后重新连接。",
    "This device's capybara-device cannot run local agents: they need capybara-device 0.1.0-rc.57 or later on macOS. Update capybara-device on that computer, then connect it again.",
  ),
};

/** The machine's owner refused host services for every plugin (`hostServices` is `never`). */
const STEP_SERVICES_NEVER: Step = {
  text: text(
    "这台电脑的所有者选择了不再询问。只有电脑所有者可以更改此设置，请让其在这台电脑上运行 capybara-device services enable，然后重试。",
    "The owner of this computer chose Never. Only the owner can change this by running capybara-device services enable on this computer. Then try again.",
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

const INSTALL: Record<AgentKind, Step> = {
  claude: {
    text: text(
      "这台电脑上没有找到 Claude Code。安装后再添加：",
      "Claude Code was not found on this device. Install it, then add it again:",
    ),
    command: "npm install -g @anthropic-ai/claude-code",
  },
  codex: {
    text: text(
      "这台电脑上没有找到 Codex。安装后再添加：",
      "Codex was not found on this device. Install it, then add it again:",
    ),
    command: "npm install -g @openai/codex",
  },
  agy: {
    text: text(
      "这台电脑上没有找到 Antigravity（agy）。请安装它，并确认 agy 在终端的 PATH 中，然后再添加。",
      "Antigravity (agy) was not found on this device. Install it and make sure agy is on the terminal's PATH, then add it again.",
    ),
  },
};

const LOGIN_COMMAND: Record<AgentKind, string> = {
  claude: "claude",
  codex: "codex login",
  agy: "agy",
};

const UPGRADE_COMMAND: Partial<Record<AgentKind, string>> = {
  claude: "claude update",
  codex: "npm install -g @openai/codex@latest",
};

/** What must be fixed on the device before the agent can run, from its detect result. */
export function fixFor(kind: AgentKind, d: AgentDetection): Step | undefined {
  const label = labelOf(kind);
  if (!d.installed) return INSTALL[kind];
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
 * The claim that marks a start in flight, and how long it counts: the kernel allows a person
 * scope 120 s, and the machine's dialog 90 s of them.
 */
const STARTING_CLAIM = "starting";
const STARTING_GUARD_MS = 120_000;

/** How a start of the host service ended (see `startService`). */
type StartOutcome = { ok: true } | { refused: Blocked } | { error: unknown };

function consentStep(b: Blocked, hostServices: PersonalDeviceView["hostServices"]): Step {
  switch (b.reason) {
    case "never":
      return STEP_SERVICES_NEVER;
    case "changed":
      return {
        text: text(
          "插件已更新，需要电脑所有者重新授权。请重试，并让所有者在这台电脑上确认。",
          "The plugin was updated and needs the owner's approval again. Try again and have the owner approve it on this computer.",
        ),
      };
    case "timeout":
      return b.prompt === undefined
        ? {
            text: text(
              "授权请求已超时。请在电脑所有者方便确认时重试。没有图形界面的电脑上可以运行 capybara-device prompts list 查看待处理请求。",
              "The approval request timed out. Try again when the owner can answer. On a computer without a display, run capybara-device prompts list to see waiting requests.",
            ),
          }
        : {
            text: text(
              "这台电脑上有一条授权请求等待处理。电脑所有者可以在本机终端或通过 SSH 运行以下命令来批准。",
              "An approval request is waiting on this computer. The owner can approve it by running the following command in a terminal on this computer or over SSH.",
            ),
            command: `capybara-device prompts allow ${b.prompt}`,
          };
    case "not-now":
      return {
        text: text(
          "电脑所有者选择了「暂不」。大约 5 分钟后重试，电脑就可以再次询问。",
          'The owner chose "Not now". Try again in about 5 minutes so the computer can ask again.',
        ),
      };
    case "declined":
      return {
        text: text(
          "刚才的授权请求被拒绝或无人应答。请等几分钟再试。",
          "The last approval request was declined or went unanswered. Try again in a few minutes.",
        ),
      };
    case "revoked":
      return {
        text: text(
          "本地智能体的授权已被撤销。请重试，让电脑所有者重新授权。",
          "Approval for local agents was revoked. Try again so the owner can approve them on this computer.",
        ),
      };
    case "unreadable":
      return {
        text: text(
          "无法读取这台电脑的授权记录。请在电脑上检查授权文件。",
          "The approval record cannot be read. Check the consent file on this computer.",
        ),
      };
    case "full":
      return {
        text: text(
          "这台电脑上已批准的主机服务已达到上限。电脑所有者可以运行 capybara-device services list 查看服务，再运行 capybara-device services revoke <extension>.<service> 撤销其中一项授权，然后重试。",
          "This computer has reached the limit of approved host services. The owner can remove one with capybara-device services revoke <extension>.<service> (see capybara-device services list), then try again.",
        ),
      };
    case "rate_limited":
      return {
        text: text(
          "这台电脑上的授权请求过多。请稍后重试。",
          "There have been too many approval requests on this computer. Try again later.",
        ),
      };
    case "pending":
      return {
        text: text(
          "这台电脑上正显示一条授权请求。请让电脑所有者处理。",
          "An approval request is open on this computer. Ask the owner to answer it there.",
        ),
      };
    default:
      return b.reason === undefined && hostServices === "never" ? STEP_SERVICES_NEVER : STEP_DIALOG;
  }
}

/** The localized next step for a refusal of the device link. */
export function stepOfBlocked(b: Blocked, hostServices: PersonalDeviceView["hostServices"]): Step {
  switch (b.code) {
    case "signature_required":
    case "host_consent_missing": {
      const step =
        b.code === "signature_required"
          ? { text: text("请在设备页面签名后重试。", "Sign on the device page, then try again.") }
          : consentStep(b, hostServices);
      if (
        b.signingRequestId &&
        hostServices !== "never" &&
        !["never", "full", "unreadable", "allowed-late"].includes(b.reason ?? "")
      )
        return { ...step, signingRequestId: b.signingRequestId };
      return step;
    }
    case "capability_missing":
      return STEP_UPDATE_DEVICE;
    default:
      return { text: text(`设备拒绝了请求：${b.message}`, b.message) };
  }
}

/** A refusal that holds the agents back until the person acts (the add is kept as pending). */
const isPending = (code: string) =>
  code === "host_consent_missing" || code === "signature_required";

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
    const starting = await store.claimedWithin(owner, ids, STARTING_CLAIM, STARTING_GUARD_MS);
    let asked = starting.length > 0;
    const blockedBy = new Map<string, Blocked | null>();
    await Promise.all(
      devices.map(async (d) => {
        // a start waits for the owner's dialog: another ensure now could ask the owner again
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
        blockedBy.set(d.deviceId, r.blocked);
        asked ||= r.asked;
      }),
    );
    return { owner, devices, added, states: states0, usage, blockedBy, asked, starting };
  }

  function agentView(
    kind: AgentKind,
    device: PersonalDeviceView,
    added: { defaults: AgentDefaults } | undefined,
    detect: AgentDetection | undefined,
    blocked: Blocked | null,
  ): AgentView {
    const modes = (detect?.modes ?? []).map((m) => ({
      id: m.id,
      label: m.label,
      noPrompts: needsSignature(m.id),
    }));
    const view: AgentView = {
      kind,
      label: labelOf(kind),
      status: "not_added",
      found: detect === undefined ? null : detect.installed,
      defaults: added?.defaults ?? {},
      models: detect?.models ?? [],
      efforts: detect?.efforts ?? [],
      modes,
    };
    if (detect?.version !== undefined) view.version = detect.version;
    if (added === undefined) return view;
    if (blocked !== null)
      return { ...view, status: "pending", step: stepOfBlocked(blocked, device.hostServices) };
    if (device.hostServices === "never")
      return { ...view, status: "pending", step: STEP_SERVICES_NEVER };
    // nothing known yet (the consent, or what is installed): checking, with no step to take
    if (detect === undefined) return { ...view, status: "unknown" };
    const fix = fixFor(kind, detect);
    if (fix !== undefined) return { ...view, status: "pending", step: fix };
    return { ...view, status: detect.loggedIn === true ? "ready" : "unknown" };
  }

  async function devicesQuery(a: UiOrgQueryArgs): Promise<DevicesResult> {
    const { devices, added, states, blockedBy, asked, starting } = await load(a);
    const out: DeviceView[] = devices.map((d) => {
      const state = states.find((s) => s.deviceId === d.deviceId);
      const blocked = blockedBy.get(d.deviceId) ?? null;
      const mine = added.filter((x) => x.deviceId === d.deviceId);
      // an offline device shows one message; what was added there stays removable
      const kinds = d.online ? AGENT_TARGETS.map((t) => t.kind) : mine.map((x) => x.kind);
      const view: DeviceView = {
        deviceId: d.deviceId,
        name: d.name,
        online: d.online,
        agents: kinds.map((kind) =>
          agentView(
            kind,
            d,
            mine.find((x) => x.kind === kind),
            d.online ? state?.detect?.find((x) => x.kind === kind) : undefined,
            d.online ? blocked : null,
          ),
        ),
      };
      if (starting.includes(d.deviceId)) view.starting = true;
      if (d.online && blocked !== null) view.step = stepOfBlocked(blocked, d.hostServices);
      else if (d.online && d.hostServices === "never") view.step = STEP_SERVICES_NEVER;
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
  ): Promise<AgentDetection[] | string> {
    const reply = await request({ person: a.person, deviceId }, { op: "detect" }, PROBE_TIMEOUT_MS);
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
  ): Promise<StartOutcome | undefined> {
    const owner = ownerOf(a);
    const scope = { person: a.person, deviceId };
    const spec = await deps.spec();
    // another start of this device is in flight (its holder records the outcome): answer
    // "starting" without a second ensure, which could ask the owner again
    if (!(await store.claimRefresh(owner, deviceId, STARTING_CLAIM, STARTING_GUARD_MS)))
      return undefined;
    let detached = false;
    const record = (blocked: Blocked | null) =>
      store.saveBlocked(owner, deviceId, blocked).catch((e: unknown) =>
        log.warn("local-agents: the outcome of a start was not saved", {
          orgId: a.orgId,
          deviceId,
          err: e instanceof Error ? e.message : String(e),
        }),
      );
    const running = (async (): Promise<StartOutcome> => {
      try {
        // the one use of the person handle: the kernel checks it at entry only
        await deviceAccess.ensureHostService(scope, spec);
      } catch (e) {
        const refused = refusalOf(e);
        if (refused === null) return { error: e };
        await record(refused);
        return { refused };
      }
      await record(null);
      return { ok: true };
    })()
      .catch((error: unknown): StartOutcome => ({ error }))
      .then(async (out) => {
        // only the holder releases; a late failure that is no refusal (timeout, network) is
        // logged: nobody waits for it any more
        if ("error" in out && detached)
          log.warn("local-agents: a start of the device's service failed after the action ended", {
            orgId: a.orgId,
            deviceId,
            err: out.error instanceof Error ? out.error.message : String(out.error),
          });
        await store.releaseClaim(owner, deviceId, STARTING_CLAIM).catch(() => undefined);
        return out;
      });
    const out = await within(running, deps.startWaitMs ?? START_WAIT_MS, a.signal);
    if (out === undefined) detached = true;
    return out;
  }

  async function add(
    a: UiOrgActionArgs,
    deviceId: string,
    kind: AgentKind,
  ): Promise<UiActionResult> {
    const owner = ownerOf(a);
    const device = await deviceOf(a, deviceId);
    if (device === undefined) return refuse(NOT_YOUR_DEVICE);
    if ((await store.addedAgent(owner, deviceId, kind)) !== undefined) return DONE;
    if (!device.online) return refuse(OFFLINE);
    // the owner refused host services: kept as pending until they enable them on the machine
    if (device.hostServices === "never") {
      await store.addAgent(owner, deviceId, kind);
      return DONE;
    }
    const started = await startService(a, deviceId);
    if (started === undefined) {
      // still waiting for the owner on the machine: added as pending, the page shows the rest
      await store.addAgent(owner, deviceId, kind);
      return { toast: STARTING, invalidate: [QUERY_DEVICES, QUERY_USAGE] };
    }
    if ("refused" in started) {
      const refused = started.refused;
      if (isPending(refused.code)) {
        // consent: added as pending with the step; ready once the owner allows it
        await store.addAgent(owner, deviceId, kind);
        return DONE;
      }
      // refused with its own fix: an old or non-macOS capybara-device, or the refusal's message
      const step = stepOfBlocked(refused, device.hostServices);
      return refuse(
        refused.code === "capability_missing"
          ? { zh: step.text.zh, en: `${step.text.en} (${refused.message})` }
          : stepText(step),
      );
    }
    if ("error" in started) {
      log.warn("local-agents: the device's service did not start for an add", {
        orgId: a.orgId,
        deviceId,
        err: started.error instanceof Error ? started.error.message : String(started.error),
      });
      return refuse(UNREACHABLE);
    }
    let detected: AgentDetection[] | string;
    try {
      detected = await detectNow(a, deviceId);
    } catch (e) {
      log.warn("local-agents: detect failed for an add", {
        orgId: a.orgId,
        deviceId,
        err: e instanceof Error ? e.message : String(e),
      });
      return refuse(UNREACHABLE);
    }
    if (typeof detected === "string") return refuse(text(`设备返回：${detected}`, detected));
    const d = detected.find((x) => x.kind === kind);
    if (d === undefined) return refuse(INSTALL[kind].text);
    const fix = fixFor(kind, d);
    if (fix !== undefined) return refuse(stepText(fix));
    await store.addAgent(owner, deviceId, kind);
    return DONE;
  }

  async function setDefaults(
    a: UiOrgActionArgs,
    deviceId: string,
    kind: AgentKind,
    p: Record<string, unknown>,
  ): Promise<UiActionResult> {
    const owner = ownerOf(a);
    if ((await store.addedAgent(owner, deviceId, kind)) === undefined)
      return refuse(text("先添加这个智能体。", "Add this agent first."));
    const state = (await store.deviceStates(owner, [deviceId]))[0];
    const d = state?.detect?.find((x) => x.kind === kind);
    if (d === undefined)
      return refuse(
        text(
          "设备还没有上报这个智能体的选项，请稍后再试。",
          "The device has not reported this agent's options yet. Try again in a moment.",
        ),
      );
    const allowed = {
      model: d.models.map((m) => m.id),
      effort: d.efforts,
      mode: d.modes.map((m) => m.id),
    };
    const defaults: AgentDefaults = {};
    for (const key of ["model", "effort", "mode"] as const) {
      const v = p[key];
      if (v === undefined || v === null || v === "") continue;
      if (typeof v !== "string" || !allowed[key].includes(v))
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
    const online = targets.filter((d) => d.online);
    if (typeof deviceId === "string" && online.length === 0)
      return refuse(
        text(
          "设备已离线，连接上线后才能刷新用量。",
          "The device is offline. Connect it to refresh usage.",
        ),
      );
    const results = await Promise.allSettled(online.map((d) => refreshDevice(a, d)));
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
          return add(a, deviceId, kind);
        case ACTION_REMOVE:
          await store.removeAgent(ownerOf(a), deviceId, kind);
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
