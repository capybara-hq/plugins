import type { MachineConsent, SandboxRoots } from "@capybara-hq/plugin-sdk";
import type { DeviceFeature } from "@capybara-hq/plugin-sdk/device-protocol";

export interface Binding {
  deviceId: string;
  generation: string;
  status: "pending" | "active" | "retired";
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

export interface DeviceState {
  connection: Connection | null;
  binding: Binding | null;
}

export interface DeviceChange<T> {
  result: T;
  connection?: Connection;
  binding?: Binding;
}

export interface DeviceRows {
  read(deviceId: string): Promise<DeviceState>;
  change<T>(deviceId: string, fn: (s: DeviceState) => DeviceChange<T>): Promise<T>;
  connectionOf(deviceId: string, orgId: string): Promise<Connection | null>;
  forget(deviceId: string): Promise<void>;
}

export interface DeviceLocalStore {
  binding(deviceId: string): Promise<Binding | null>;
  state(deviceId: string): Promise<DeviceState>;
  change<T>(deviceId: string, fn: (s: DeviceState) => DeviceChange<T>): Promise<T>;
  connectionOf(deviceId: string, orgId: string): Promise<Connection | null>;
  forget(deviceId: string): Promise<void>;
}

export class ConnectionOrganizationMismatch extends Error {}

export function storeOver(rows: DeviceRows): DeviceLocalStore {
  return {
    binding: async (deviceId) => (await rows.read(deviceId)).binding,
    state: (deviceId) => rows.read(deviceId),
    change: (deviceId, fn) => rows.change(deviceId, fn),
    connectionOf: (deviceId, orgId) => rows.connectionOf(deviceId, orgId),
    forget: (deviceId) => rows.forget(deviceId),
  };
}
