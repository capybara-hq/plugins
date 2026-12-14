import { randomUUID } from "node:crypto";
import {
  type DeviceFence,
  DeviceOfflineError,
  FileSystemGoneError,
  StaleFenceError,
} from "@capybara-hq/plugin-sdk";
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

export function allocateFileSystem(store: DeviceLocalStore, id: string) {
  return store.change(
    id,
    ({ connection, fileSystem, scopedOrgId }) => {
      const orgId = connection?.orgId ?? scopedOrgId;
      if (!orgId) throw new DeviceOfflineError(id);
      if (fileSystem && !fileSystem.deleted) return { result: { id: fileSystem.id } };
      const next = { orgId, id: randomUUID(), legacy: fileSystem?.legacy ?? false, deleted: false };
      return { result: { id: next.id }, fileSystem: next };
    },
    true,
  );
}

export function deleteFileSystem(store: DeviceLocalStore, id: string, expected?: string) {
  return store.change(
    id,
    ({ connection, fileSystem, scopedOrgId }) => {
      if (expected !== undefined && fileSystem?.id !== expected) return { result: undefined };
      const orgId = connection?.orgId ?? scopedOrgId;
      if (!orgId) {
        if (fileSystem && !fileSystem.deleted) throw new DeviceOfflineError(id);
        return { result: undefined };
      }
      if (!fileSystem && !connection) return { result: undefined };
      return {
        result: undefined,
        fileSystem: {
          orgId,
          id: fileSystem?.id ?? randomUUID(),
          legacy: fileSystem?.legacy ?? false,
          deleted: true,
        },
      };
    },
    true,
  );
}

// Only the generation and connection that started a create can publish its result.
export function reserve(
  store: DeviceLocalStore,
  deviceId: string,
  fence: DeviceFence,
  now: () => number,
  fsId?: string,
) {
  return store.change(
    deviceId,
    ({ connection, binding, fileSystem, scopedOrgId }) => {
      if (fsId !== undefined) {
        if (
          !fileSystem ||
          (!connection && !scopedOrgId) ||
          (fsId === deviceId && !fileSystem.legacy)
        )
          throw new DeviceOfflineError(deviceId);
        if (fileSystem.deleted || fileSystem.id !== fsId)
          throw new FileSystemGoneError("The local file system handle was retired");
      }
      checkFence(binding, fence);
      if (binding?.status === "destroying")
        throw new Error("Retry device cleanup before creating a new instance");
      if (!connection) throw new DeviceOfflineError(deviceId);
      const generation = nextGeneration(binding?.generation ?? null, now());
      return {
        binding: { deviceId, generation, status: "pending", fenceToken: fence.token },
        result: { generation, connectionId: connection.connectionId },
      };
    },
    fsId !== undefined,
  );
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

export function reserveDestroy(
  store: DeviceLocalStore,
  id: string,
  generation: string | undefined,
  fence: DeviceFence | null,
) {
  return store.change<{ generation: string; connectionId: string } | undefined>(
    id,
    ({ binding, connection }) => {
      if (!binding || (generation !== undefined && binding.generation !== generation))
        return { result: undefined };
      checkFence(binding, fence);
      const next = { ...binding, ...(fence && { fenceToken: fence.token }) };
      if (binding.status === "retired") return { binding: next, result: undefined };
      if (!connection) throw new DeviceOfflineError(id);
      return {
        binding: { ...next, status: "destroying" },
        result: { generation: binding.generation, connectionId: connection.connectionId },
      };
    },
  );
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
