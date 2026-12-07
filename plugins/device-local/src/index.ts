import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  type DeviceProvider,
  defineExtension,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { createDialInHandler } from "./hello.js";
import { pgRows } from "./pg-rows.js";
import { createDeviceLocalProvider } from "./provider.js";
import { reportFor, supportFor } from "./report.js";
import { storeOver } from "./store.js";

export { createInstanceBindings, InstanceBindingError, nextGeneration } from "./bindings.js";
export {
  failureOf,
  machineCall,
  ON_MACHINE_PREFIX,
  POLICY_REFUSAL_PREFIX,
} from "./frames.js";
export { createDialInHandler, decideHello, type HelloRefusal } from "./hello.js";
export {
  applyOwnerReport,
  decideOwnerReport,
  type OwnerFacts,
  type OwnerReportOutcome,
  ownerFactsOf,
  type StoredOwnerReport,
  storedOwnerReportOf,
} from "./owner-report.js";
export { pgRows } from "./pg-rows.js";
export { PROJECT_REFUSAL_TEXT, projectRefusalError } from "./project-refusal.js";
export {
  commandLimits,
  createDeviceLocalProvider,
  type DeviceLocalLifecycle,
  deviceIdOfName,
  EXEC_DEADLINE_MARGIN_MS,
  FRAME_ENVELOPE_BYTES,
  frameCapacity,
  type LocalDeviceHandle,
  maxReadBytes,
  OP_DEADLINE_MS,
  relayer,
} from "./provider.js";
export {
  closedSupport,
  describeLocalDevice,
  deviceReportOf,
  reportFor,
  reportMoved,
  revisionOf,
  sharedRootsValue,
  supportFor,
  supportOf,
} from "./report.js";
export {
  type Binding,
  type BindVia,
  type Connection,
  type DeviceChange,
  type DeviceLocalStore,
  type DeviceRows,
  type DeviceState,
  type InstalledBinding,
  storeOver,
  viaOf,
} from "./store.js";

/**
 * `device-provider@1` over the kernel's dial-in channel: a machine signs in with `capybara-device`
 * (protocol `capybara-device/6`) and serves one device; every operation is relayed to it.
 */
const plugin = defineExtension({
  name: "device-local",
  version: "0.1.0-rc.25",
  sdk: "^0.1.0-rc.101",
  provides: [
    {
      value: DEVICE_PROVIDER_EXTENSION_POINT,
      purpose: {
        zh: "向平台提供本机设备能力，将智能体的文件与命令操作中继到成员接入的个人电脑",
        en: "Provides the local device provider so agent file and command operations can be relayed to a member's connected computer",
      },
    },
  ],
  permissions: {
    dialIn: {
      protocol: DEVICE_DIAL_IN_PROTOCOL,
      purpose: {
        zh: "接受运行 capybara-device 的个人电脑通过拨入通道连接平台并转发设备操作帧",
        en: "Accepts dial-in connections from computers running capybara-device and relays device operation frames over that channel",
      },
    },
  },
  migrations: {
    path: "../migrations",
    tables: [
      {
        value: "connections",
        purpose: {
          zh: "保存每台已接入本机设备的连接握手信息、运行模式、共享根目录与所有者上报策略",
          en: "Stores each connected local device's handshake metadata, runtime mode, shared roots, and owner-reported policy",
        },
      },
      {
        value: "bindings",
        purpose: {
          zh: "保存每台本机设备当前实例世代的绑定状态、权限上限与运行时校验记录",
          en: "Stores each local device's active instance generation binding, permission ceiling, and runtime attestation records",
        },
      },
    ],
  },
  setup(ctx) {
    const store = storeOver(pgRows(() => ctx.db));
    const provider: DeviceProvider = {
      ...createDeviceLocalProvider(ctx, store),
      /** From the stored rows only; the org is learned here (a hello names none). */
      async report(device, signal) {
        signal.throwIfAborted();
        return reportFor(store, device);
      },
      /** From the stored rows only, never a machine round trip. */
      async permissionSupport(h, signal) {
        signal.throwIfAborted();
        return supportFor(store, h);
      },
      dialIn: createDialInHandler(ctx, store),
    };
    ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, provider);
  },
});

export default plugin;
