import type { MachineConsent, SandboxRoots } from "@capybara-hq/plugin-sdk";
import type { DeviceFeature } from "@capybara-hq/plugin-sdk/device-protocol";

export interface Binding {
  deviceId: string;
  generation: string;
  status: "pending" | "active" | "destroying" | "retired";
  fenceToken?: number;
}

export interface Connection {
  deviceId: string;
  orgId: string;
  machineId: string;
  connectionId: string;
  machineEpoch: number;
  roots: SandboxRoots;
  home: string | null;
  sessionIsolation: boolean;
  features: DeviceFeature[];
  consent: MachineConsent;
}

export interface FileSystemRecord {
  id: string;
  orgId: string;
  deleted: boolean;
  legacy: boolean;
}

export interface DeviceState {
  fileSystem?: FileSystemRecord;
  scopedOrgId?: string;
  connection: Connection | null;
  binding: Binding | null;
}

export interface DeviceChange<T> {
  fileSystem?: FileSystemRecord;
  result: T;
  connection?: Connection;
  binding?: Binding;
}

export interface DeviceRows {
  read(deviceId: string): Promise<DeviceState>;
  change<T>(
    deviceId: string,
    fn: (s: DeviceState) => DeviceChange<T>,
    withFileSystem?: boolean,
  ): Promise<T>;
  deviceOfFileSystem(id: string): Promise<string | undefined>;
  lifecycle<T>(deviceId: string, fn: (s: DeviceState) => Promise<T>): Promise<T>;
  connectionOf(deviceId: string, orgId: string): Promise<Connection | null>;
  forget(deviceId: string): Promise<void>;
}

export interface DeviceLocalStore {
  binding(deviceId: string): Promise<Binding | null>;
  state(deviceId: string): Promise<DeviceState>;
  change<T>(
    deviceId: string,
    fn: (s: DeviceState) => DeviceChange<T>,
    withFileSystem?: boolean,
  ): Promise<T>;
  deviceOfFileSystem(id: string): Promise<string | undefined>;
  lifecycle<T>(deviceId: string, fn: (s: DeviceState) => Promise<T>): Promise<T>;
  connectionOf(deviceId: string, orgId: string): Promise<Connection | null>;
  forget(deviceId: string): Promise<void>;
}

export class ConnectionOrganizationMismatch extends Error {}

export function storeOver(rows: DeviceRows): DeviceLocalStore {
  return {
    binding: async (deviceId) => (await rows.read(deviceId)).binding,
    state: (deviceId) => rows.read(deviceId),
    change: (deviceId, fn, fs) => rows.change(deviceId, fn, fs),
    deviceOfFileSystem: rows.deviceOfFileSystem,
    lifecycle: rows.lifecycle,
    connectionOf: (deviceId, orgId) => rows.connectionOf(deviceId, orgId),
    forget: (deviceId) => rows.forget(deviceId),
  };
}
