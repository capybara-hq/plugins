import { parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { describe, expect, it } from "vitest";
import { fakeDeviceHello } from "./fixtures/fake-dial-in/hello.js";

describe("the fake machine's hello", () => {
  it("is a valid protocol 7 hello body", () => {
    for (const outside of [true, false]) {
      const parsed = parseDeviceFrame(fakeDeviceHello(outside), "hello");
      expect(parsed.consent.hostServices).toBe("on");
      expect(parsed.permissionSupport.outsideSandbox).toBe(outside);
    }
  });

  it("is refused with a field the old protocol had", () => {
    expect(() =>
      parseDeviceFrame({ ...fakeDeviceHello(true), ownerCeiling: {} }, "hello"),
    ).toThrow();
  });
});
