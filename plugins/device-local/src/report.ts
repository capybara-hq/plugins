import { createHash } from "node:crypto";
import type {
  ConsentState,
  DeviceRef,
  DeviceReport,
  DeviceReportLimit,
  DeviceText,
  MachineConsent,
  SandboxHandle,
  SandboxPermissionSupport,
} from "@capybara-hq/plugin-sdk";
import { parseSandboxPermissionSupport } from "@capybara-hq/plugin-sdk/device-protocol";
import type { Binding, Connection, DeviceLocalStore } from "./store.js";

/** Support that admits nothing, naming why (the kernel shows the reason). */
export function closedSupport(unavailableReason: string): SandboxPermissionSupport {
  return parseSandboxPermissionSupport({
    version: 2,
    boundary: "operation",
    restricted: null,
    network: { openPublic: false, allowlist: false, perOperationHosts: false },
    outsideSandbox: false,
    background: false,
    unavailableReason,
  });
}

/**
 * The support in a fixed key order (stored copies come back from jsonb in its own order). A
 * machine's own loopback claim is left out: it is never reported ({@link supportOf}).
 */
const canonicalSupport = (s: SandboxPermissionSupport) => {
  const p = parseSandboxPermissionSupport(s);
  return {
    version: p.version,
    boundary: p.boundary,
    restricted: p.restricted && {
      filesystem: p.restricted.filesystem,
      network: p.restricted.network,
      native: p.restricted.native,
      concurrentScopes: p.restricted.concurrentScopes,
    },
    network: {
      openPublic: p.network.openPublic,
      allowlist: p.network.allowlist,
      perOperationHosts: p.network.perOperationHosts,
    },
    outsideSandbox: p.outsideSandbox,
    background: p.background,
    unavailableReason: p.unavailableReason ?? null,
  };
};

/** The consent in a fixed shape: the approved services as sorted `<id> <digest>` entries. */
const canonicalConsent = (c: MachineConsent) => ({
  epoch: c.epoch,
  revision: c.revision,
  outsideSandbox: c.outsideSandbox,
  hostServices: c.hostServices,
  services: c.services.map((s) => `${s.id} ${s.digest}`).sort(),
});

/**
 * Everything a report and the bound generation's support are made of, in a fixed shape: the
 * revision is its hash, so it moves whenever any of it moves:
 * - the owner's consent on the machine (its revision and every answer in it);
 * - the enrollment epoch and revision of the machine's pinned keys;
 * - the machine (its epoch moves when it is revoked or a new login's machine says hello);
 * - the device directory (roots, home);
 * - the instance generation, its binding state, the runtime identity it was installed under (the
 *   environment fingerprint among it) and the permission support stored with it.
 * Times and connection ids are left out: a reconnect of the same machine with the same facts keeps
 * the revision, so it never invalidates what was approved.
 */
function revisionFacts(c: Connection | null, b: Binding | null) {
  return {
    v: 2,
    connection: c && {
      epoch: c.machineEpoch,
      roots: [c.roots.workspace, c.roots.skills, c.roots.tmp],
      home: c.home,
      consent: canonicalConsent(c.consent),
      keysRevision: c.keysRevision && [c.keysRevision.epoch, c.keysRevision.revision],
    },
    binding: b && {
      generation: b.generation,
      status: b.status,
      unattested: b.unattested === true,
      runtime: b.installed && {
        runtimeHash: b.installed.runtimeIdentity.runtimeHash,
        helperHash: b.installed.runtimeIdentity.helperHash,
        imageFingerprint: b.installed.runtimeIdentity.imageFingerprint,
      },
      support: b.installed && canonicalSupport(b.installed.permissionSupport),
    },
  };
}

/** The report revision of a device's rows (a sha256, hex). */
export const revisionOf = (c: Connection | null, b: Binding | null): string =>
  createHash("sha256")
    .update(JSON.stringify(revisionFacts(c, b)))
    .digest("hex");

/**
 * Whether the report of the rows moved between `before` and `after` (its revision). The kernel is
 * told (`ctx.devices.reportChanged`) exactly when this is true.
 */
export const reportMoved = (
  before: { connection: Connection | null; binding: Binding | null },
  after: { connection: Connection | null; binding: Binding | null },
): boolean =>
  revisionOf(before.connection, before.binding) !== revisionOf(after.connection, after.binding);

/**
 * What a device with an owner may do on the computer (device model design, §5.2), short enough
 * that every consent combination fits `DEVICE_REPORT_LIMITS.descriptionChars`.
 */
const RULES: DeviceText = {
  en: "Reads the computer except secrets and other connections; writes in the project (if any), workspace and temp; internet and localhost open; private addresses need approval",
  zh: "读取整台电脑（密钥和其他连接除外）；在项目（如有）、工作区和临时目录中写入；可访问互联网和 localhost；访问内网地址需批准",
};

const OUTSIDE: Record<ConsentState, DeviceText> = {
  on: { en: "outside the sandbox only per approved call", zh: "仅在获批的单次调用中在沙箱外运行" },
  off: {
    en: "outside the sandbox after the owner's yes on the computer",
    zh: "电脑主人在电脑上同意后才可在沙箱外运行",
  },
  never: { en: "the owner keeps every call in the sandbox", zh: "电脑主人让每个调用都留在沙箱内" },
};

const HOST_SERVICES: Record<ConsentState, DeviceText> = {
  on: {
    en: "trusted plugins may run programs as the owner",
    zh: "平台信任的插件可以电脑主人的身份运行程序",
  },
  off: {
    en: "trusted plugins ask the owner to run programs",
    zh: "平台信任的插件运行程序前先征得电脑主人同意",
  },
  never: {
    en: "the owner allows no programs from trusted plugins",
    zh: "电脑主人不允许平台信任的插件运行程序",
  },
};

/**
 * What the device may do on the computer: the fixed rules of a device with an owner, then running
 * outside the sandbox and host services as the owner's consent on the computer has them.
 */
export function describeLocalDevice(consent: MachineConsent): DeviceText {
  const outside = OUTSIDE[consent.outsideSandbox];
  const host = HOST_SERVICES[consent.hostServices];
  return {
    en: `${RULES.en}; ${outside.en}; ${host.en}.`,
    zh: `${RULES.zh}；${outside.zh}；${host.zh}。`,
  };
}

const OUTSIDE_VALUE: Record<ConsentState, DeviceText> = {
  on: { en: "per approved call", zh: "仅限获批的单次调用" },
  off: { en: "asks on the computer first", zh: "先在电脑上询问" },
  never: { en: "off", zh: "关闭" },
};

const HOST_VALUE: Record<ConsentState, DeviceText> = {
  on: { en: "on", zh: "开启" },
  off: { en: "asks on the computer first", zh: "先在电脑上询问" },
  never: { en: "off", zh: "关闭" },
};

/** The owner's consent on the computer, read only (changed only there, with capybara-device). */
function limitsOf(consent: MachineConsent): DeviceReportLimit[] {
  const lines: DeviceReportLimit[] = [
    {
      label: { en: "Outside the sandbox", zh: "沙箱外运行" },
      value: OUTSIDE_VALUE[consent.outsideSandbox],
    },
    { label: { en: "Host services", zh: "主机服务" }, value: HOST_VALUE[consent.hostServices] },
  ];
  if (consent.services.length > 0)
    lines.push({
      label: { en: "Approved host services", zh: "已批准的主机服务" },
      value: { en: String(consent.services.length) },
    });
  return lines;
}

/**
 * The device report (`DeviceProvider.report`) from the stored rows: never a machine round trip.
 * Before the machine's first hello it says so; the revision still names the binding.
 */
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

/**
 * The permission support of the instance `h` (`DeviceProvider.permissionSupport`), from stored
 * facts only (never a machine round trip): what the machine attested when it installed its
 * binding, with running outside the sandbox only while the owner's consent is not `never` (`off`
 * keeps it: the machine asks its owner in a dialog on the first such call). A machine's own claim
 * of loopback ports is never reported: a device with an owner reaches localhost without grants.
 * Closed when the handle is not this provider's, no binding is installed or no hello is stored.
 *
 * A handle whose instance the machine will never serve again (the device's binding is another
 * generation, or the machine's last hello did not attest it: the program restarted unbound) still
 * reads the installed binding's support: the kernel records support as evidence before it uses an
 * instance and never treats a failed read as gone, so the gone answer is the provider's operations'
 * (`SandboxGoneError` before anything reaches the machine, `createDeviceLocalProvider`), on which
 * the kernel recreates the instance and binds a new generation.
 */
export function supportOf(
  h: SandboxHandle,
  c: Connection | null,
  b: Binding | null,
): SandboxPermissionSupport {
  const generation = (h as { generation?: unknown }).generation;
  if (typeof generation !== "string")
    return closedSupport("The instance handle is not a connected machine's instance");
  if (b?.status !== "installed" || !b.installed)
    return closedSupport("The instance's binding on the machine is not complete yet; retry");
  if (!c)
    return closedSupport("The machine has not said hello yet; connect it with capybara-device");
  const attested = b.installed.permissionSupport;
  const { loopbackPorts: _claimed, ...network } = attested.network;
  return parseSandboxPermissionSupport({
    ...attested,
    network,
    outsideSandbox: attested.outsideSandbox && c.consent.outsideSandbox !== "never",
  });
}

/**
 * `DeviceProvider.report` over the store: the device's org is learned on the first call (a hello
 * names none); a device whose rows belong to another org reads as never connected.
 */
export async function reportFor(
  store: Pick<DeviceLocalStore, "connectionOf" | "state">,
  device: Pick<DeviceRef, "deviceId" | "orgId">,
): Promise<DeviceReport> {
  const connection = await store.connectionOf(device.deviceId, device.orgId);
  const s = await store.state(device.deviceId);
  if (!connection && s.connection) return deviceReportOf(null, null);
  return deviceReportOf(connection, s.binding);
}

/** `DeviceProvider.permissionSupport` over the store ({@link supportOf}). */
export async function supportFor(
  store: Pick<DeviceLocalStore, "state">,
  h: SandboxHandle,
): Promise<SandboxPermissionSupport> {
  const { connection, binding } = await store.state(h.id);
  return supportOf(h, connection, binding);
}
