import type {
  DeviceAccessCtx,
  DeviceServiceSpec,
  Logger,
  PersonalDeviceView,
  UiActionResult,
  UiOrgActionArgs,
  UiOrgQueryArgs,
} from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind } from "../daemon/protocol.js";
import { REFUSAL_TEXT } from "./device-link.js";
import { INSTALL, LOGIN_COMMAND, UPGRADE_COMMAND } from "./guidance.js";
import { QUERY_DEVICES, QUERY_USAGE, RESTARTING, type Step, type Text } from "./page-types.js";
import type { createRefresher } from "./refresh.js";
import type { DiscoveryDevice } from "./selection.js";
import { SERVICE } from "./service.js";
import type { AddedAgent, Blocked, Owner, Store } from "./store.js";
import { AGENT_TARGETS, labelOf } from "./target.js";

export interface PageContext {
  store: Store;
  deviceAccess: Pick<DeviceAccessCtx, "personalDevices" | "ensureHostService" | "hostRequest">;
  spec: () => Promise<DeviceServiceSpec>;
  log: Logger;
  now: () => Date;
  refresher: ReturnType<typeof createRefresher>;
  startWaitMs: number;
}

export const text = (zh: string, en: string): Text => ({ zh, en });

/** The device program is too old for host services, or the machine is not a Mac. */
export const STEP_UPDATE_DEVICE: Step = {
  text: text(
    "这台设备上的 capybara-device 不支持本地智能体：需要 macOS 上支持协议 10 的 capybara-device。请在这台电脑上更新 capybara-device，然后重新连接。",
    "This device's capybara-device cannot run local agents: they need capybara-device with protocol 10 support on macOS. Update capybara-device on that computer, then connect it again.",
  ),
};

export const STEP_DISABLED: Step = {
  text: text(
    "请让电脑所有者在设备设置中开启主机服务，然后重试。",
    "Ask the owner to enable host services in the device settings, then try again.",
  ),
};

export const OFFLINE: Text = text(
  "设备已离线，请先让它连接上线，再重试。",
  "The device is offline. Connect it, then try again.",
);

export const NOT_YOUR_DEVICE: Text = text(
  "这不是你的个人设备。",
  "This is not one of your personal devices.",
);

export const UNREACHABLE: Text = text(
  "暂时连不上这台设备，请稍后再试。",
  "The device could not be reached. Try again in a moment.",
);

/** How long an action waits for the host service to start before it answers "starting". */
export const START_WAIT_MS = 3_000;
/**
 * The longest the machine shows the owner's dialog. A start the action's end cut (an isolated
 * revision's person handle ends with its invocation) keeps its claim. Management reads
 * use the recorded outcome or report an expired attempt.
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

/** The host shows the reason in a toast. */
export const refuse = (t: Text) => ({ toast: t, tone: "error" }) as const;
export const STARTING: Text = text(
  "正在启动本地智能体服务。",
  "Starting the local agents service.",
);
export const ROTATING: UiActionResult = {
  toast: RESTARTING,
  invalidate: [QUERY_DEVICES, QUERY_USAGE],
};
export const DONE: UiActionResult = { invalidate: [QUERY_DEVICES, QUERY_USAGE] };

export const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

export function singleId(input: unknown): string | undefined {
  return record(input) &&
    Object.keys(input).length === 1 &&
    typeof input.deviceId === "string" &&
    input.deviceId.trim() !== ""
    ? input.deviceId
    : undefined;
}

export function displayedKinds({ device: d, state }: DiscoveryDevice, preferences: AddedAgent[]) {
  return AGENT_TARGETS.map((t) => t.kind).filter(
    (kind) =>
      d.online ||
      preferences.some((p) => p.deviceId === d.deviceId && p.kind === kind) ||
      state?.detect?.some((x) => x.kind === kind && x.installed),
  );
}

export function refusal(state: DiscoveryDevice["state"]): Blocked | null {
  return state?.blocked?.code === "not_running" ? null : (state?.blocked ?? null);
}

export const ownerOf = (a: { orgId: string; accountId: string }): Owner => ({
  orgId: a.orgId,
  accountId: a.accountId,
});

/** The person's device, or undefined when it is not one of their personal devices. */
export async function deviceOf(
  ctx: PageContext,
  a: UiOrgActionArgs | UiOrgQueryArgs,
  deviceId: string,
): Promise<PersonalDeviceView | undefined> {
  const matches = (await ctx.deviceAccess.personalDevices(ownerOf(a))).filter(
    (d) => d.deviceId === deviceId,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** Whether the kernel saw the owner deny this plugin's start on the device at or after `since`. */
export function deniedSince(
  device: PersonalDeviceView | undefined,
  since: Date | undefined,
): boolean {
  if (device === undefined || since === undefined) return false;
  return device.hostServiceStarts.some(
    (s) => s.service === SERVICE && s.state === "denied" && Date.parse(s.at) >= since.getTime(),
  );
}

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

export function stepOfBlocked(b: Blocked, hostServices?: boolean | null): Step {
  switch (b.code) {
    case NOT_STARTED.code:
      return {
        text: text(
          "服务未启动，请检查设备状态后重试。",
          "The service did not start. Check the device status and try again.",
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
            "请打开设备详情查看主机服务状态。如有待审核请求，请审核后重试。",
            "Open device details to review host service status. Check any pending requests, then try again.",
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
