import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  type DeviceProvider,
  defineExtension,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { createDialInHandler } from "./hello.js";
import { pgRows } from "./pg-rows.js";
import { createDeviceLocalProvider } from "./provider.js";
import { reportFor } from "./report.js";
import { storeOver } from "./store.js";

export { nextGeneration } from "./bindings.js";
export {
  capped,
  failureOf,
  MACHINE_MESSAGE_MAX_CHARS,
  machineCall,
  ON_MACHINE_PREFIX,
  POLICY_REFUSAL_PREFIX,
  SERVICE_OP_DEADLINE_MS,
} from "./frames.js";
export { createDialInHandler, decideHello, type HelloRefusal } from "./hello.js";
export { pgRows } from "./pg-rows.js";
export { PROJECT_REFUSAL_TEXT, projectRefusalError } from "./project-refusal.js";
export {
  createDeviceLocalProvider,
  type DeviceLocalLifecycle,
  deviceIdOfName,
  EXEC_DEADLINE_MARGIN_MS,
  FRAME_ENVELOPE_BYTES,
  frameCapacity,
  type LocalDeviceHandle,
  maxReadBytes,
  OP_DEADLINE_MS,
} from "./provider.js";
export {
  describeLocalDevice,
  deviceReportOf,
  reportFor,
  reportMoved,
  revisionOf,
} from "./report.js";
export {
  type Binding,
  type Connection,
  type DeviceChange,
  type DeviceLocalStore,
  type DeviceRows,
  type DeviceState,
  storeOver,
} from "./store.js";

/**
 * `device-provider@2` over the kernel's dial-in channel: a machine signs in with `capybara-device`
 * (protocol `capybara-device/10`) and serves one device; every operation is relayed to it with the
 * rules the kernel sent, and the machine reports its owner's consent.
 */
const plugin = defineExtension({
  name: "device-local",
  version: "0.1.0-rc.31",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: DEVICE_PROVIDER_EXTENSION_POINT,
      purpose: {
        zh: "向平台提供成员自己电脑上的设备，将智能体的文件与命令操作中继到成员接入的电脑",
        en: "Provides devices on members' own computers, relaying agent file and command operations to the connected computer",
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
          zh: "保存每台已接入电脑的设备的连接握手信息、目录与电脑主人在电脑上给出的同意",
          en: "Stores each connected computer's handshake metadata, directories, and the consent its owner gave on the computer",
        },
      },
      {
        value: "file_systems",
        purpose: {
          zh: "保存每台设备的文件系统标识与删除状态",
          en: "Tracks the current filesystem identity and deletion state for each device",
        },
      },
      {
        value: "bindings",
        purpose: {
          zh: "保存每台电脑上设备的实例世代和围栏令牌",
          en: "Stores each computer's instance generation and fencing token",
        },
      },
    ],
  },
  setup(ctx) {
    if (DEVICE_DIAL_IN_PROTOCOL !== "capybara-device/10")
      throw new Error("Device Local requires an SDK supporting capybara-device/10.");
    const store = storeOver(pgRows(() => ctx.db));
    const provider: DeviceProvider = {
      ...createDeviceLocalProvider(ctx, store),

      async report(device, signal) {
        signal.throwIfAborted();
        return reportFor(store, device);
      },

      dialIn: createDialInHandler(ctx, store),
    };
    ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, provider);
  },
});

export default plugin;
