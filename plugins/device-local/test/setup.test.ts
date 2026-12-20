import { DEVICE_PROVIDER_EXTENSION_POINT, type ExtensionContext } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import plugin from "../src/index.js";

it("registers the complete provider without reading device capabilities during isolated setup", async () => {
  const provide = vi.fn();
  const ctx = {
    provide,
    get dialIn(): never {
      throw new Error("ctx.dialIn is unavailable in the isolated child");
    },
    get devices(): never {
      throw new Error("ctx.devices is unavailable in the isolated child");
    },
  };
  await plugin.setup(ctx as unknown as ExtensionContext);

  expect(provide).toHaveBeenCalledTimes(1);
  const method = expect.any(Function);
  expect(provide).toHaveBeenCalledWith(DEVICE_PROVIDER_EXTENSION_POINT, {
    declarations: {
      owner: true,
      outsideSandbox: true,
      privateHosts: true,
      egressAllowlist: false,
      hostServices: true,
    },
    dialIn: { onHello: method, onFrame: method, onClose: method },
    report: method,
    createFileSystem: method,
    destroyFileSystem: method,
    destroyFileSystemByName: method,
    create: method,
    resume: method,
    suspend: method,
    destroy: method,
    destroyByName: method,
    exec: method,
    startBackground: method,
    backgroundStatus: method,
    backgroundTail: method,
    kill: method,
    readFile: method,
    writeFile: method,
    stat: method,
    list: method,
    scan: method,
    stopTree: method,
    lowerCeiling: method,
    ensureService: method,
    stopHostService: method,
    stopService: method,
    serviceStatus: method,
    syncServiceNetwork: method,
    serviceRequest: method,
    openStream: method,
  });
});
