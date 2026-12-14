import { randomUUID } from "node:crypto";
import type {
  DeviceProvider,
  DeviceServiceSpec,
  ExecResult,
  OperationRules,
  SandboxHandle,
  SandboxLimits,
} from "@capybara-hq/plugin-sdk";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
import { createDockerSandbox, type DockerSandboxProvider } from "../src/index.js";
import type { DockerSandboxConfig, DockerSandboxTestOptions } from "../src/provider.js";

/**
 * Test convenience for the lifecycle and file tests that do not care about the call shapes of
 * `device-provider@2`: the same provider with `exec`, the file calls, `resume` and `ensureService`
 * taking the short forms these tests were written with (the signal inside the options, a call's
 * rules defaulted). Every call goes straight to the real provider; `rules` is what the tests set
 * on the wrapper (default: the whole instance writable, no public host, no private host).
 */

export const newExecTag = () => deviceExecTag(Date.now(), randomUUID());

export const ACTOR = { accountId: "acc-1", conversationId: "conv-1" };

export const instanceRules = (over: Partial<OperationRules> = {}): OperationRules => ({
  writeRoots: "instance",
  privateHosts: [],
  publicNetwork: { allowlist: [] },
  ...over,
});

/** The resource limits a test passes (`diskMb` and the rest). */
export const limits = (over: Partial<SandboxLimits> = {}): SandboxLimits => ({
  cpu: 1,
  memoryMb: 512,
  diskMb: 1024,
  maxCommandSeconds: 600,
  ...over,
});

interface ShortExec {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  tag?: string;
  actor?: typeof ACTOR;
  rules?: OperationRules;
  signal: AbortSignal;
}

export interface ShortProvider
  extends Omit<
    DockerSandboxProvider,
    "exec" | "readFile" | "writeFile" | "stat" | "resume" | "create" | "ensureService"
  > {
  /** What the wrapper sends as a call's rules. */
  rules: OperationRules;
  exec(h: SandboxHandle, a: ShortExec): Promise<ExecResult>;
  readFile(
    h: SandboxHandle,
    path: string,
    o: { maxBytes: number; signal: AbortSignal },
  ): ReturnType<DeviceProvider["readFile"]>;
  writeFile(h: SandboxHandle, path: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  stat(h: SandboxHandle, path: string, signal: AbortSignal): ReturnType<DeviceProvider["stat"]>;
  resume(h: SandboxHandle, signal: AbortSignal): ReturnType<DeviceProvider["resume"]>;
  create(
    a: Omit<Parameters<DeviceProvider["create"]>[0], "rules"> & { rules?: OperationRules },
  ): ReturnType<DeviceProvider["create"]>;
  ensureService(
    h: SandboxHandle,
    spec: DeviceServiceSpec,
    signal: AbortSignal,
    o?: { ifRunning?: boolean },
  ): ReturnType<NonNullable<DeviceProvider["ensureService"]>>;
  /** The real provider. */
  real: DockerSandboxProvider;
}

export function createDockerSandboxShort(
  cfg: DockerSandboxConfig,
  test?: DockerSandboxTestOptions,
  log?: Parameters<typeof createDockerSandbox>[2],
): ShortProvider {
  const real = createDockerSandbox(cfg, test, log);
  const self: ShortProvider = Object.assign(Object.create(real) as DockerSandboxProvider, {
    real,
    rules: instanceRules(),
    exec: (h: SandboxHandle, a: ShortExec) =>
      real.exec(
        h,
        {
          command: a.command,
          ...(a.cwd !== undefined && { cwd: a.cwd }),
          ...(a.env !== undefined && { env: a.env }),
          timeoutMs: a.timeoutMs,
          maxOutputBytes: a.maxOutputBytes,
          tag: a.tag ?? newExecTag(),
          actor: a.actor ?? ACTOR,
          rules: a.rules ?? self.rules,
        },
        a.signal,
      ),
    readFile: (h: SandboxHandle, path: string, o: { maxBytes: number; signal: AbortSignal }) =>
      real.readFile(h, { path, maxBytes: o.maxBytes, rules: self.rules }, o.signal),
    writeFile: (h: SandboxHandle, path: string, bytes: Uint8Array, signal: AbortSignal) =>
      real.writeFile(h, { path, bytes, rules: self.rules }, signal),
    stat: (h: SandboxHandle, path: string, signal: AbortSignal) =>
      real.stat(h, { path, rules: self.rules }, signal),
    resume: (h: SandboxHandle, signal: AbortSignal) =>
      real.resume(h, { rules: self.rules }, signal),
    create: async (a: Parameters<ShortProvider["create"]>[0]) => ({
      ...(await real.create({ ...a, rules: a.rules ?? self.rules })),
      networkFence: a.fence,
    }),
    ensureService: (
      h: SandboxHandle,
      spec: DeviceServiceSpec,
      signal: AbortSignal,
      o?: { ifRunning?: boolean },
    ) => real.ensureService(h, spec, { rules: self.rules, ...o }, signal),
  }) as ShortProvider;
  return self;
}
