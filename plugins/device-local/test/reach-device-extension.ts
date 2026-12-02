import type { DeviceProvider } from "@capybara-hq/plugin-sdk";
import plugin from "../src/index.js";

/**
 * The policy PR will add this authority at kernel admission. Supply it here to exercise the
 * released device and the real relay without requiring the kernel to have those settings yet.
 */
export default {
  ...plugin,
  setup(ctx: Parameters<NonNullable<typeof plugin.setup>>[0]) {
    const ceiling = process.env.CAPYBARA_TEST_DEVICE_LOCAL_E2E_REACH;
    if (ceiling !== "machine" && ceiling !== "paths" && ceiling !== "workspace")
      throw new Error("Set a valid E2E project reach ceiling");
    return plugin.setup?.({
      ...ctx,
      provide(point, impl) {
        const provider = impl as DeviceProvider;
        const scoped: DeviceProvider = {
          ...provider,
          operation(handle, scope, signal) {
            if (!provider.operation) throw new Error("device-local must provide scoped operations");
            const { generation } = handle as { generation?: string };
            if (!generation) throw new Error("device-local must bind a generation");
            return provider.operation(
              handle,
              { ...scope, projectReach: { ceiling, instanceGeneration: generation } },
              signal,
            );
          },
        };
        ctx.provide(point, scoped);
      },
    });
  },
};
