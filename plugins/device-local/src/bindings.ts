import { type DeviceFence, DeviceOfflineError, StaleFenceError } from "@capybara-hq/plugin-sdk";
import type { Binding, DeviceLocalStore } from "./store.js";

/**
 * The generation after `previous`: the clock in milliseconds, or one more than `previous` when the
 * clock is not ahead of it (a rolled-back clock, two creates within one millisecond). Generations
 * are decimal integers that only grow per device.
 */
export function nextGeneration(previous: string | null, nowMs: number): string {
  const now = BigInt(Math.max(0, Math.floor(nowMs)));
  if (previous === null) return now.toString();
  const after = BigInt(previous) + 1n;
  return (now > after ? now : after).toString();
}

export function checkFence(b: Binding | null, fence: DeviceFence | null) {
  if (fence && b?.fenceToken !== undefined && b.fenceToken > fence.token)
    throw new StaleFenceError("A newer device holder already changed this instance", {
      current: b.fenceToken,
    });
}

// Never hold the database lock over a dial-in request. Only the generation and connection
// that started a create can publish its result, even if an older reply arrives last.
export function reserve(
  store: DeviceLocalStore,
  deviceId: string,
  fence: DeviceFence,
  now: () => number,
) {
  return store.change(deviceId, ({ connection, binding }) => {
    checkFence(binding, fence);
    if (!connection) throw new DeviceOfflineError(deviceId);
    const generation = nextGeneration(binding?.generation ?? null, now());
    return {
      binding: { deviceId, generation, status: "pending", fenceToken: fence.token },
      result: { generation, connectionId: connection.connectionId },
    };
  });
}

export function activate(
  store: DeviceLocalStore,
  id: string,
  generation: string,
  connectionId: string,
) {
  return store.change(id, ({ connection, binding }) => {
    if (
      binding?.generation !== generation ||
      binding.status !== "pending" ||
      connection?.connectionId !== connectionId
    )
      throw new Error("The connection or instance changed during device creation");
    return { binding: { ...binding, status: "active" }, result: undefined };
  });
}

export function retire(
  store: DeviceLocalStore,
  deviceId: string,
  generation: string,
  fence: DeviceFence | null,
) {
  return store.change(deviceId, ({ binding }) => {
    if (binding?.generation !== generation) return { result: undefined };
    checkFence(binding, fence);
    return {
      result: undefined,
      binding: { ...binding, status: "retired", ...(fence && { fenceToken: fence.token }) },
    };
  });
}
