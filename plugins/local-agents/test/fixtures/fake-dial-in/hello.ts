import type { DeviceHello } from "@capybara-hq/plugin-sdk/device-protocol";

/**
 * A valid protocol 7 hello body (`parseDeviceFrame(body, "hello")`): what a `capybara-device`
 * machine sends after the envelope's own facts. `outsideSandbox` is the permission report's
 * escalation claim (it is still part of protocol 7); the owner's consent on the machine is
 * `consent`, with host services allowed.
 */
export function fakeDeviceHello(outsideSandbox: boolean, revision = 1): DeviceHello {
  return {
    roots: { workspace: "/work", skills: "/skills", tmp: "/tmp/cap" },
    sessionIsolation: true,
    permissionSupport: {
      version: 2,
      boundary: "operation",
      restricted: { filesystem: true, network: true, native: true, concurrentScopes: true },
      network: { openPublic: false, allowlist: true, perOperationHosts: true },
      outsideSandbox,
      background: false,
    },
    keysRevision: { epoch: "e1", revision: 0 },
    consent: { epoch: "e1", revision, outsideSandbox: "on", hostServices: "on", services: [] },
    instanceGeneration: "1",
  };
}
