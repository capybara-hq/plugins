import type { DeviceHello } from "@capybara-hq/plugin-sdk/device-protocol";

/** Protocol 9 reports local maxima independently of a service's current placement. */
export function fakeDeviceHello(outsideSandbox: boolean, revision = 1): DeviceHello {
  return {
    roots: { workspace: "/work", skills: "/skills", tmp: "/tmp/cap" },
    sessionIsolation: false,
    consent: { epoch: "e1", revision, outsideSandbox, hostServices: true },
  };
}
