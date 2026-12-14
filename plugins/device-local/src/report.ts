import { createHash } from "node:crypto";
import type {
  DeviceRef,
  DeviceReport,
  DeviceReportLimit,
  DeviceText,
  MachineConsent,
} from "@capybara-hq/plugin-sdk";
import type { Binding, Connection, DeviceLocalStore } from "./store.js";

const canonicalConsent = (c: MachineConsent) => ({
  epoch: c.epoch,
  revision: c.revision,
  outsideSandbox: c.outsideSandbox,
  hostServices: c.hostServices,
});

function revisionFacts(c: Connection | null, b: Binding | null) {
  return {
    v: 3,
    connection: c && {
      epoch: c.machineEpoch,
      roots: [c.roots.workspace, c.roots.skills, c.roots.tmp],
      home: c.home,
      consent: canonicalConsent(c.consent),
    },
    binding: b && {
      generation: b.generation,
      status: b.status,
    },
  };
}

export const revisionOf = (c: Connection | null, b: Binding | null): string =>
  createHash("sha256")
    .update(JSON.stringify(revisionFacts(c, b)))
    .digest("hex");

export const reportMoved = (
  before: { connection: Connection | null; binding: Binding | null },
  after: { connection: Connection | null; binding: Binding | null },
): boolean =>
  revisionOf(before.connection, before.binding) !== revisionOf(after.connection, after.binding);

const RULES: DeviceText = {
  en: "Reads the computer except secrets and other connections; writes in the project (if any), workspace and temp; internet and localhost open; private addresses need approval",
  zh: "读取整台电脑（密钥和其他连接除外）；在项目（如有）、工作区和临时目录中写入；可访问互联网和 localhost；访问内网地址需批准",
};

export function describeLocalDevice(consent: MachineConsent): DeviceText {
  const outside = consent.outsideSandbox
    ? { en: "outside the sandbox only per approved call", zh: "仅在获批的单次调用中在沙箱外运行" }
    : { en: "the owner keeps every call in the sandbox", zh: "电脑主人让每个调用都留在沙箱内" };
  const host = consent.hostServices
    ? {
        en: "trusted plugins may run programs as the owner",
        zh: "平台信任的插件可以电脑主人的身份运行程序",
      }
    : { en: "the owner allows no host services", zh: "电脑主人不允许主机服务" };
  return {
    en: `${RULES.en}; ${outside.en}; ${host.en}.`,
    zh: `${RULES.zh}；${outside.zh}；${host.zh}。`,
  };
}
function limitsOf(consent: MachineConsent): DeviceReportLimit[] {
  const off = { en: "off", zh: "关闭" };
  return [
    {
      label: { en: "Outside the sandbox", zh: "沙箱外运行" },
      value: consent.outsideSandbox ? { en: "per approved call", zh: "仅限获批的单次调用" } : off,
    },
    {
      label: { en: "Host services", zh: "主机服务" },
      value: consent.hostServices ? { en: "on", zh: "开启" } : off,
    },
  ];
}
export function deviceReportOf(c: Connection | null, b: Binding | null): DeviceReport {
  const revision = revisionOf(c, b);
  if (!c)
    return {
      revision,
      description: {
        en: "Waiting for the computer to connect with capybara-device.",
        zh: "等待电脑用 capybara-device 连接。",
      },
      home: null,
      limits: [],
      reset: false,
    };
  return {
    revision,
    description: describeLocalDevice(c.consent),
    // the base of an auto-mode project's relative path on the owner's own system
    home: c.home,
    limits: limitsOf(c.consent),
    // the files are the machine owner's directory: the provider never resets them
    reset: false,
  };
}

export async function reportFor(
  store: Pick<DeviceLocalStore, "connectionOf" | "state">,
  device: Pick<DeviceRef, "deviceId" | "orgId">,
): Promise<DeviceReport> {
  const connection = await store.connectionOf(device.deviceId, device.orgId);
  const s = await store.state(device.deviceId);
  if (!connection && s.connection) return deviceReportOf(null, null);
  return deviceReportOf(connection, s.binding);
}
