import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import {
  type DeviceFence,
  type DeviceProvider,
  type DeviceRef,
  type DeviceReport,
  type DeviceReportLimit,
  type DeviceServiceStatus,
  type ExecResult,
  FileSystemGoneError,
  type Logger,
  SANDBOX_TAG_RE,
  SandboxGoneError,
  type SandboxHandle,
  type SandboxLimits,
  StaleFenceError,
  validateAllowHost,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import {
  abortReason,
  createDockerClient,
  type DockerClient,
  isStatus,
  type RequestOpts,
  StreamDemuxer,
} from "./docker-api.js";
import {
  checkListPath,
  finishList,
  finishScan,
  LIST_MAX_OUTPUT_BYTES,
  LIST_PATH,
  LIST_SCRIPT,
  LIST_TIMEOUT_SECONDS,
  listLimit,
} from "./listing.js";
import { createOperations, type OperationTransport, refusedFrame } from "./operations.js";
import { OPERATION_AGENT } from "./runtime-source.js";
import {
  DOWNLOADS_DIR_SCRIPT,
  isFilesNeeded,
  managerArgv,
  managerRequest,
  parseManagerReply,
  relayArgv,
  relayRequest,
  relayStream,
  SERVICE_DOWNLOADS_DIR,
  SERVICE_IMAGE_TOO_OLD,
  SERVICE_RUN_ROOT,
  SERVICE_STATE_ROOT,
  SERVICE_UID,
  SERVICE_USER,
  serviceStateDir,
} from "./services.js";

/**
 * The error when the Docker daemon has not registered the configured runtime: how to register
 * gVisor, or the explicit runc opt-out and what it costs.
 */
export function unregisteredRuntimeMessage(runtime: "runc" | "runsc"): string {
  return (
    `device-docker: the container runtime "${runtime}" is not registered in the Docker daemon. ` +
    "Install gVisor and register runsc in the daemon (https://gvisor.dev/docs/user_guide/install/), " +
    `or set extensionConfig."device-docker".runtime to "runc" to opt out: under runc every ` +
    "device shares the host kernel, so one kernel exploit crosses organizations."
  );
}

/** The images published with a given device-docker version (the plugins repo's image workflow). */
export function publishedImages(version: string): { sandbox: string; egress: string } {
  return {
    sandbox: `ghcr.io/capybara-hq/capybara-sandbox:${version}`,
    egress: `ghcr.io/capybara-hq/capybara-sandbox-egress:${version}`,
  };
}

/**
 * The SDK's provider with `update` always present: it applies a new `limits.network` to an existing
 * instance, `"updated"` when the egress proxy took the new host list in place (or, for an instance
 * of an earlier version, was recreated with a wider one), `"recreate"` when the container itself
 * must be recreated (network kind or environment differ, or the container is gone). Limits are
 * fixed when the instance (container) is created.
 */
export type DockerSandboxProvider = DeviceProvider &
  Required<
    Pick<
      DeviceProvider,
      | "update"
      | "list"
      | "scan"
      | "permissionSupport"
      | "operation"
      | "prepare"
      | "browse"
      | "revokeOperation"
      | "background"
      | "ensureService"
      | "stopService"
      | "serviceStatus"
      | "serviceRequest"
      | "openStream"
    >
  > & {
    readonly limitsApplyAt: "instance";
  };

/**
 * The egress proxy's modes: `open-public` reaches any public host on any port (private, loopback,
 * link-local and metadata addresses are refused by resolved IP), `allowlist` only the given hosts.
 */
export type ProxyMode = SandboxLimits["network"]["kind"];

/** The network an instance gets: none (`NetworkMode: none`), or the egress proxy in one of its modes. */
export type EgressMode = "none" | ProxyMode;

/** What `create` builds for given limits (pure; see {@link planInstance}). */
export interface InstancePlan {
  /** `none` for an empty allowlist (the kill switch); otherwise the egress proxy's mode. */
  mode: EgressMode;
  /** The proxy's host list (`allowlist`); empty otherwise. */
  allowHosts: string[];
  /** `ShmSize` in bytes (one profile for every instance). */
  shmBytes: number;
}

/** The provider's config: the deployment config (index.ts DeploymentConfig) with images resolved. */
export interface DockerSandboxConfig {
  /** Docker socket proxy address: `tcp://host:port` or `unix:///path`. */
  endpoint: string;
  /** The container runtime: gVisor's runsc (the deployment config's default) or runc (opt-out). */
  runtime: "runc" | "runsc";
  /**
   * The shared sandbox network: every egress proxy joins it for its outbound leg. Created as a
   * bridge with container-to-container traffic disabled when it does not exist.
   */
  network: string;
  egressProxyImage: string;
  /**
   * The sandbox image `create` uses when it gets no `image` (the plugin passes the image published
   * with its own version). Without it, `create` without `image` fails.
   */
  defaultImage?: string | undefined;
  /** Driver of the workspace volume; when set, `DriverOpts.size` limits its size. */
  volumeDriver?: string | undefined;
  /**
   * The plugin version (the extension manifest's), the first part of the device report's
   * revision; unset in tests that build the provider directly.
   */
  version?: string | undefined;
  /**
   * Refuse `limits.network.kind === "open-public"` in `create` / `update` (default `false`): for
   * locked-down deployments. The error names this setting so an operator can find it.
   */
  refuseOpenNetwork?: boolean | undefined;
  /**
   * The deployment's own ranges (IPv4 / IPv6 CIDRs) every egress proxy refuses on top of its
   * built-in list (`DENIED_CIDRS`).
   */
  deniedCidrs?: string[] | undefined;
}

/**
 * **Test only** options: only code that calls {@link createDockerSandbox} directly can pass them;
 * the plugin's deployment config cannot (index.ts's deployment schema is strict, extra keys throw).
 */
export interface DockerSandboxTestOptions {
  /** Extra labels on every container, volume and network the plugin creates (tests clean up by them). */
  labels?: Record<string, string>;
  /**
   * The egress proxy pins these host names to the given IPs and exempts them from the private
   * address check (in `allowlist` they must still be on the list). Lets a local HTTP service in a
   * test stand in for an allowed target.
   */
  egressTestHosts?: Record<string, string>;
  /**
   * The egress proxy's resolver answers these host names with the given IPs, with no exemption:
   * the answer is judged like any resolved address (a name that resolves into a closed class).
   */
  egressTestResolve?: Record<string, string>;
  /**
   * Creates instances as an earlier plugin version did: no egress control label, no config volume
   * (the proxy-swap path of `update` for such instances).
   */
  legacyEgress?: boolean;
  /**
   * A file the background supervisor of `taskId` waits for after it recorded itself and before its
   * final admission check (a readiness barrier for the start/revoke and start/stop race tests).
   */
  backgroundLaunchBarrier?: (taskId: string) => string | undefined;
  /** Runs inside `revokeOperation` between the kill and the final tombstone (restart tests). */
  afterRevokeKill?: (operationId: string) => Promise<void>;
  /** A smaller spool cap (bytes) for the background execution of `taskId`. */
  backgroundSpoolCapBytes?: (taskId: string) => number | undefined;
  /**
   * Runs between a background execution's root preparation and its supervisor (race tests). It
   * receives the exact supervisor request, channel name and token included, to simulate a leak.
   */
  beforeBackgroundLaunch?: (
    taskId: string,
    leaked: Readonly<Record<string, unknown>>,
  ) => Promise<void>;
  /** Drops the background start reply of `taskId` as if the transport lost it (reconcile tests). */
  loseBackgroundAck?: (taskId: string) => boolean;
  /**
   * Replaces the background start's command for `taskId` (tests that kill or stop the real
   * `bg-start` before it forks its supervisor).
   */
  backgroundStartCommand?: (taskId: string, cmd: string[]) => string[];
  /**
   * Receives the exact bytes written to the background start's stdin and returns the bytes to
   * write instead (deterministic interception tests: steal, then write back).
   */
  interceptBackgroundStdin?: (taskId: string, stdin: Uint8Array) => Promise<Uint8Array>;
  /** Sees the size of every request written to the service manager's stdin (R27 tests). */
  onServiceManagerStdin?: (name: string, bytes: number) => void;
}

/** The sandbox user (the image's `sandbox`): commands and file operations run as it. */
const SANDBOX_USER = "1000:1000";
const ROOT_USER = "0:0";
/**
 * The user of the container's main processes (init and `sleep infinity`): root, with every
 * capability dropped. The sandbox user cannot signal them, so `kill 1`, `pkill sleep` and
 * `kill -9 -1` cannot stop the container. Every exec names its user explicitly and never runs
 * commands as this one.
 */
const INIT_USER = ROOT_USER;
/** The port the egress proxy listens on. */
const PROXY_PORT = 3128;
/** The egress proxy's SOCKS5 port. */
const SOCKS_PORT = 1080;
/** 沙箱内的进程数上限。 */
const PIDS_LIMIT = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
/** 停容器时等进程退出的秒数（之后 SIGKILL）。 */
const STOP_SECONDS = 5;
/** 中止 / 超时杀掉命令后，最多再等输出流结束这么久（毫秒），之后直接断开。 */
const KILL_GRACE_MS = 3000;
/** 没有超时的操作（文件读写）在输出流结束后最多再等退出码这么久（毫秒）。 */
const EXIT_WAIT_MS = 30_000;
/** 读文件时额外留给 stderr 的字节。 */
const STDERR_ROOM = 64 * 1024;

const LABEL = "dev.capybara.sandbox";
const LABEL_NAME = "dev.capybara.sandbox.name";
const LABEL_ROLE = "dev.capybara.sandbox.role";
const LABEL_ALLOW = "dev.capybara.sandbox.allow-hosts";
/**
 * The network (`open-public` / `allowlist` / `none`, with the host list in `LABEL_ALLOW`) the
 * container was created with. The network and host list are a lower bound of what its egress
 * proxy allows: `update` changes the proxy in place only when the new proxy allows at least as
 * much, so a proxy rebuilt from these labels (resume, after it went missing) never allows more
 * than the one in force.
 */
const LABEL_NET = "dev.capybara.sandbox.network";
/** The proxy mode an egress proxy container runs (on the proxy container itself). */
const LABEL_EGRESS_MODE = "dev.capybara.sandbox.mode";
/**
 * On the sandbox container and its egress proxy: the proxy takes host list changes in place
 * through its control socket and keeps the list in force on the instance's config volume
 * (`<name>-egress-conf`). Set at `create` on every instance this version makes; labels never
 * change later. For such an instance the sandbox labels hold the create-time list, which after an
 * in-place narrowing is wider than the list in force, so a lost proxy is rebuilt only from the
 * volume, never from the labels.
 */
const LABEL_CONTROL = "dev.capybara.sandbox.egress-control";
/**
 * The device services generation an instance was made for: `2` = services as their own user
 * (plugins#210). An instance without it (made before) answers `gone` on resume, so the kernel
 * recreates it on the same files and the current image; its old services (the sandbox user's,
 * readable by agent commands) end with it.
 */
const LABEL_SERVICES = "dev.capybara.sandbox.services";
const SERVICES_VERSION = "2";
/**
 * The egress control version this provider speaks: `2` adds the kernel's fence token to every
 * apply (device update fencing design §5.1, §10 step 4). An instance (or proxy image) carrying
 * an earlier value is treated like one without the control: an allowlist change recreates it,
 * which rebuilds it fenced.
 */
const CONTROL_VERSION = "2";
/**
 * On the sandbox container and its egress proxy: the fence token the instance was created with
 * (device update fencing design §5.2). A lower bound of the token the instance holds (its proxy
 * raises its own with each in-place apply), and the identity a handle names (§5.3).
 */
const LABEL_FENCE = "dev.capybara.sandbox.fence";
/** The egress proxy's config file (on the config volume) and control socket (on a tmpfs). */
const EGRESS_CONFIG_DIR = "/config";
const EGRESS_CONTROL_DIR = "/run/egress";
/** The egress proxy image's user (`node`, uid 1000): it owns the config volume and control socket. */
const EGRESS_USER = "node";
/** How long one in-place list change may take (the proxy's own deadline is 30 s too). */
const EGRESS_APPLY_TIMEOUT_MS = 30_000;
/** The manager answered a digest-only start with "send the files" (R27). */
const FILES_NEEDED = "files-needed" as const;
/** The service manager's time limit: writing the files, then up to 30 s until the service listens. */
const SERVICE_MANAGER_TIMEOUT_MS = 90_000;

/**
 * Container / volume / network names: `create`'s and `createFileSystem`'s name
 * (`cap-device-<deviceId>`; legacy `cap-<conversationId>`) plus a suffix.
 */
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The Docker resource names under one name. The instance is the container, its egress proxy and
 * its internal network (handle id = the container name); the file system is the two volumes
 * (handle id = the name they were made under). The kernel uses one name for both.
 */
/** The largest service state volume under `volumeDriver`, in MB (a smaller disk caps it lower). */
export const SERVICE_DISK_MB_MAX = 2048;

export function sandboxResourceNames(name: string) {
  return {
    container: name,
    egress: `${name}-egress`,
    egressConf: `${name}-egress-conf`,
    network: `${name}-net`,
    workspace: `${name}-workspace`,
    skills: `${name}-skills`,
    /**
     * Device service state (src/services.ts), mounted at SERVICE_STATE_ROOT: owned by the service
     * user, which Docker copies from the image onto the empty volume at its first mount.
     */
    svc: `${name}-services`,
    /**
     * The state volume of the services before they ran as their own user (owned by the sandbox
     * user, so unusable now): removed at the next create and with the file system.
     */
    legacySvc: `${name}-svc`,
  };
}

/**
 * The network limits; a kernel that predates the network contract sends none: that falls to an
 * empty allowlist (the safe direction), never to the open public network.
 */
function networkOf(limits: SandboxLimits): SandboxLimits["network"] {
  const network: SandboxLimits["network"] | undefined = limits.network;
  if (network === undefined) return { kind: "allowlist", hosts: [] };
  if (network.kind !== "open-public" && network.kind !== "allowlist") {
    throw new Error(`unknown sandbox network kind: ${String(network.kind)}`);
  }
  return network;
}

/**
 * What an instance gets for `limits` (pure, no Docker): the network and the shm size.
 * `open-public` reaches any public host on any port; `allowlist` only the given hosts (on any
 * port), and an empty list is no network at all. `refuseOpenNetwork` throws on `open-public` before
 * Docker is touched. Every instance gets the same `/dev/shm` profile, `min(1 GiB, memoryMb / 4)`.
 */
export function planInstance(limits: SandboxLimits, refuseOpenNetwork = false): InstancePlan {
  const network = networkOf(limits);
  const shmBytes = Math.min(GIB, Math.max(1, Math.floor(limits.memoryMb / 4)) * MIB);
  if (network.kind === "open-public") {
    if (refuseOpenNetwork) {
      throw new Error(
        'Sandbox network "open-public" is refused: the device-docker plugin setting refuseOpenNetwork is true. Set extensionConfig."device-docker".refuseOpenNetwork to false, or have the org switch its cloud network to the allowlist.',
      );
    }
    return { mode: "open-public", allowHosts: [], shmBytes };
  }
  if (network.hosts.length === 0) return { mode: "none", allowHosts: [], shmBytes };
  return { mode: "allowlist", allowHosts: [...network.hosts], shmBytes };
}

/**
 * The sandbox container's environment: `HTTP(S)_PROXY` and `ALL_PROXY` / `GRPC_PROXY` through the
 * proxy's CONNECT port and `GIT_SSH_COMMAND` through its SOCKS5 port, so HTTP clients, ssh, gRPC
 * and SOCKS- or CONNECT-aware clients reach the network. No network: none of them.
 */
export function sandboxEnv(name: string, mode: EgressMode): string[] {
  const env = ["HOME=/workspace", "LANG=C.UTF-8"];
  if (mode === "none") return env;
  const host = sandboxResourceNames(name).egress;
  const proxy = `http://${host}:${PROXY_PORT}`;
  return [
    ...env,
    `HTTP_PROXY=${proxy}`,
    `HTTPS_PROXY=${proxy}`,
    `http_proxy=${proxy}`,
    `https_proxy=${proxy}`,
    "NO_PROXY=localhost,127.0.0.1,::1",
    "no_proxy=localhost,127.0.0.1,::1",
    `ALL_PROXY=${proxy}`,
    `all_proxy=${proxy}`,
    `GRPC_PROXY=${proxy}`,
    `grpc_proxy=${proxy}`,
    `GIT_SSH_COMMAND=ssh -o ProxyCommand='nc -X 5 -x ${host}:${SOCKS_PORT} %h %p'`,
  ];
}

/**
 * The proxy variables of {@link sandboxEnv} for one command, with the credentials
 * `capybara:<tag>` that make the egress proxy record the command's refusals under its operation
 * tag (egress-proxy/proxy.mjs `operationTag`; the proxy authenticates nobody). `GIT_SSH_COMMAND`
 * (SOCKS, which carries no tag) stays the instance's.
 */
export function taggedProxyEnv(name: string, tag: string): Record<string, string> {
  const proxy = `http://capybara:${tag}@${sandboxResourceNames(name).egress}:${PROXY_PORT}`;
  const env: Record<string, string> = {};
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "GRPC_PROXY",
    "grpc_proxy",
  ])
    env[key] = proxy;
  return env;
}

/**
 * The egress proxy container's environment (egress-proxy/proxy.mjs) for a mode and host list,
 * plus the deployment's denied ranges (both modes).
 */
export function egressProxyEnv(
  mode: ProxyMode,
  allowHosts: string[],
  testHosts?: Record<string, string>,
  deniedCidrs: readonly string[] = [],
  testResolve?: Record<string, string>,
  fence = 0,
): string[] {
  const env = [`MODE=${mode}`, `PORT=${PROXY_PORT}`, `SOCKS_PORT=${SOCKS_PORT}`, `FENCE=${fence}`];
  // open-public has no host list: any public host
  if (mode === "allowlist") env.push(`ALLOW_HOSTS=${JSON.stringify(allowHosts)}`);
  if (deniedCidrs.length > 0) env.push(`DENIED_CIDRS=${JSON.stringify(deniedCidrs)}`);
  if (testHosts) env.push(`CAPYBARA_EGRESS_TEST_HOSTS=${JSON.stringify(testHosts)}`);
  if (testResolve) env.push(`CAPYBARA_EGRESS_TEST_RESOLVE=${JSON.stringify(testResolve)}`);
  return env;
}

/**
 * The bridge option that leaves the internal network's host side without an IPv4 address: the
 * sandbox then has no gateway on the Docker host to reach services listening there (the egress
 * proxy, its only peer, is reached on the bridge itself).
 */
const INHIBIT_IPV4 = "com.docker.network.bridge.inhibit_ipv4";

/** The body that creates an instance's internal network (pure): no exit, no host gateway, no IPv6. */
export function internalNetworkCreateBody(name: string, labels: Record<string, string>) {
  return {
    Name: sandboxResourceNames(name).network,
    Driver: "bridge",
    Internal: true,
    EnableIPv6: false,
    Options: { [INHIBIT_IPV4]: "true" },
    Labels: labels,
  };
}

/** Whether an existing internal network has no host gateway (made by this provider version). */
export function internalNetworkHardened(options: Record<string, string> | null | undefined) {
  return options?.[INHIBIT_IPV4] === "true";
}

/** The oldest Docker Engine whose bridge driver applies {@link INHIBIT_IPV4}. */
const MIN_ENGINE_MAJOR = 25;

/** Whether a Docker Engine version (`/version` `Version`) is supported (pure). */
export function engineSupported(version: string): boolean {
  const major = /^(\d+)\./.exec(version)?.[1];
  return major !== undefined && Number(major) >= MIN_ENGINE_MAJOR;
}

/**
 * The Docker host's own addresses as denied CIDRs for the egress proxy (pure): when the endpoint is
 * local (a UNIX socket or a loopback address) the host is this machine, so its non-loopback
 * interface addresses are closed in every mode on top of the SDK's classes (a public address of the
 * host would otherwise be reachable in open-public mode). A remote Docker host's addresses are not
 * known here: list them in `deniedCidrs` (README).
 */
export function hostDeniedCidrs(
  endpoint: string,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string[] {
  let host: string;
  if (endpoint.startsWith("/") || endpoint.startsWith("unix:")) host = "localhost";
  else {
    try {
      host = new URL(endpoint.replace(/^tcp:/, "http:")).hostname.replace(/^\[|\]$/g, "");
    } catch {
      return [];
    }
  }
  const local = host === "localhost" || host === "::1" || /^127\./.test(host);
  if (!local) return [];
  const out: string[] = [];
  for (const list of Object.values(interfaces)) {
    for (const i of list ?? []) {
      if (i.internal) continue;
      const address = i.address.split("%")[0] as string;
      const family = isIP(address);
      if (family === 4) out.push(`${address}/32`);
      else if (family === 6) out.push(`${address}/128`);
    }
  }
  return [...new Set(out)];
}

/** The labels that record a plan on the sandbox container (and whether its proxy has the control). */
function planLabels(plan: InstancePlan, control = true): Record<string, string> {
  return {
    [LABEL_NET]: plan.mode,
    [LABEL_ALLOW]: JSON.stringify(plan.allowHosts),
    ...(control && { [LABEL_CONTROL]: CONTROL_VERSION }),
  };
}

/**
 * Whether a container (sandbox or proxy) or image carries this version's egress control label:
 * only such an instance takes a list in place (`updateDecision`).
 */
function hasControl(labels: Record<string, string> | null | undefined): boolean {
  return labels?.[LABEL_CONTROL] === CONTROL_VERSION;
}

/**
 * Whether an instance was made with an egress control of any version (`1` or `2`): its list may
 * have changed in place, so its labels are no lower bound and a lost proxy is rebuilt only from
 * its config volume (a version-1 file has no fence, so the rebuilt proxy refuses to start and the
 * instance is recreated, fail closed), and the list in force is read from the proxy.
 */
function hadControl(labels: Record<string, string> | null | undefined): boolean {
  const v = labels?.[LABEL_CONTROL];
  return v === "1" || v === CONTROL_VERSION;
}

/** The create-time fence token a container's labels record; null without a valid one. */
export function labelFence(labels: Record<string, string> | null | undefined): number | null {
  const v = labels?.[LABEL_FENCE];
  if (v === undefined || !/^(0|[1-9][0-9]{0,15})$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

/** The fence token a handle names (this version's handles carry one; older ones do not). */
export function handleFence(h: SandboxHandle): number | undefined {
  const f = (h as SandboxHandle & { fence?: unknown }).fence;
  return typeof f === "number" && Number.isSafeInteger(f) && f >= 0 ? f : undefined;
}

/**
 * Whether container `labels` belong to the incarnation handle `h` names (device update fencing
 * design §5.3): a handle with a fence names the instance created with that token, so a container
 * under the same name with another (or no) fence label is a replacement, and the handle's instance
 * is gone. A handle without a fence (made by an earlier version) matches any container.
 */
export function sameIncarnation(h: SandboxHandle, labels: Record<string, string> | null): boolean {
  const want = handleFence(h);
  return want === undefined || labelFence(labels) === want;
}

/** A valid token from the kernel, or undefined (an older kernel sends none). */
function tokenOf(fence: DeviceFence | null | undefined): number | undefined {
  const t = fence?.token;
  return typeof t === "number" && Number.isSafeInteger(t) && t >= 0 ? t : undefined;
}

/**
 * The digest of an egress list (pure), the same as the proxy's `allowDigest`
 * (egress-proxy/proxy.mjs; test/egress-proxy-control.test.ts keeps them equal): sha256 over the
 * mode, the hosts and the denied ranges, each sorted and without duplicates.
 */
export function egressAllowDigest(c: {
  mode: string;
  hosts: readonly string[];
  deniedCidrs: readonly string[];
}): string {
  const sorted = (l: readonly string[]) => [...new Set(l)].sort();
  return createHash("sha256")
    .update(
      JSON.stringify({ mode: c.mode, hosts: sorted(c.hosts), deniedCidrs: sorted(c.deniedCidrs) }),
    )
    .digest("hex");
}

/**
 * The network a container was created with; `null` when the labels are missing or unreadable (a
 * container made by a provider without this contract).
 */
function labelNetwork(
  labels: Record<string, string>,
): { mode: EgressMode; allowHosts: string[] } | null {
  const kind = labels[LABEL_NET];
  if (kind !== "none" && kind !== "open-public" && kind !== "allowlist") return null;
  let allowHosts: string[] = [];
  try {
    const parsed = JSON.parse(labels[LABEL_ALLOW] ?? "[]") as unknown;
    if (Array.isArray(parsed)) allowHosts = parsed.filter((h) => typeof h === "string");
  } catch {
    return null;
  }
  return { mode: kind, allowHosts };
}

/**
 * How `update` moves an instance from its container `labels` to `plan` (pure):
 * - `"apply"`: allowlist to a non-empty allowlist on an instance with the egress control label:
 *   the proxy takes the new list in place (wider, narrower or both) and keeps its connections the
 *   new list still covers.
 * - `"swap"`: recreate only the egress proxy, for open-public to open-public (no list changes, so
 *   the swap, which deletes the proxy first and cannot be fenced, applies nothing a stale holder
 *   could widen).
 * - `"recreate"`: everything else, an allowlist change on an instance of an earlier version (no
 *   control label of this version) included: it is rebuilt fenced (device update fencing design
 *   §10 step 4). A change of network kind recreates, allowlist to open-public
 *   too: the labels then say what the instance has, and `resume` can hold an open-public instance
 *   to `refuseOpenNetwork` by its labels.
 */
export function updateDecision(
  labels: Record<string, string>,
  plan: InstancePlan,
): "apply" | "swap" | "recreate" {
  const from = labelNetwork(labels);
  // A container without this contract's labels may have no internal network at all: a proxy swap
  // cannot give it one, so it must be recreated.
  if (from === null) return "recreate";
  // No network is applied by recreating the container in every direction: `update` cannot add or
  // remove an internal network in place, so `none` to `none` is a recreate too (the decision
  // `update` makes for a `none` plan).
  if (plan.mode === "none" || from.mode === "none") return "recreate";
  if (plan.mode === "open-public" || from.mode === "open-public") {
    return plan.mode === from.mode ? "swap" : "recreate";
  }
  return hasControl(labels) ? "apply" : "recreate";
}

/**
 * The proxy mode of a plan `update` applies in place. `updateDecision` answers `"recreate"` for
 * every `none` plan, so this only narrows the type; a `none` reaching it would be a bug.
 */
function proxyModeOf(plan: InstancePlan): ProxyMode {
  if (plan.mode === "none") throw new Error("no-network plan cannot be applied in place");
  return plan.mode;
}

/**
 * Whether an egress proxy container runs another image than the configured one (pure). The image
 * id decides when both are known: the configured reference may name a newer build under the same
 * tag (a moving tag, a local rebuild), and a container made from the same image under another
 * reference is current. Without an id on either side the references are compared.
 */
export function proxyImageStale(
  proxy: { id?: string | undefined; ref?: string | undefined },
  configured: { id?: string | undefined; ref: string },
): boolean {
  if (proxy.id !== undefined && configured.id !== undefined) return proxy.id !== configured.id;
  return proxy.ref !== undefined && proxy.ref !== configured.ref;
}

/**
 * 沙箱里的硬时限比 `timeoutMs` 多出的秒数：正常情况下插件这边先按 `timeoutMs` 杀掉命令；内核副本崩溃
 * （插件这边的计时随之消失、断开连接也不结束命令）时由沙箱里的 `timeout` 兜底。
 */
export const IN_SANDBOX_GRACE_SECONDS = 5;

/**
 * The PATH every provider-run script and lookup uses: root-owned system directories only. The
 * image's own PATH starts with `/workspace/.cache/npm-global/bin`, which the sandbox user can
 * write, so a sandboxed command could otherwise plant a `timeout`, `pgrep`, `head`, ... there that
 * a later wrapper, kill script or root file write would run (#106). Only the user's own command
 * keeps the image's PATH.
 */
export const SYSTEM_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";

/** The absolute `setsid` every exec starts with (never looked up on the image's PATH). */
export const SETSID = "/usr/bin/setsid";

/**
 * 命令包装：在新会话里跑（setsid），先把会话 id 写到 `<ctl>.pid`，再看有没有 `<ctl>.kill`（杀的请求先到）；
 * 中止时按会话杀掉命令派生的全部进程。命令经 `timeout -s KILL` 运行：到沙箱里的时限即杀掉它所在的进程组。
 * After a timeout (124 or 137) the wrapper also kills what is left of its session: uutils `timeout`
 * (Ubuntu 26.04's default coreutils) kills only its child, not the child's process group (#7).
 * The wrapper looks up `timeout` and its own tools on `$4` (the system PATH) only; the command
 * itself runs with the PATH the exec was given (#106).
 * `$0` 是标记、`$1` 是 ctl、`$2` 是命令、`$3` 是沙箱里的时限（秒）、`$4` 是系统 PATH。
 */
const EXEC_WRAPPER =
  'c=$1; u=$PATH; PATH=$4; echo $$ > "$c.pid" 2>/dev/null; if [ -e "$c.kill" ]; then exit 137; fi; ' +
  't=$(command -v timeout) || { rm -f "$c.pid"; exit 127; }; ' +
  'PATH=$u; "$t" -s KILL "$3" /bin/bash -c "$2"; s=$?; PATH=$4; ' +
  "if [ $s -eq 124 ] || [ $s -eq 137 ]; then " +
  'for p in $(pgrep -s $$); do [ "$p" = $$ ] || kill -9 "$p" 2>/dev/null; done; fi; ' +
  'rm -f "$c.pid"; exit $s';

/** `exec` 在容器里实际运行的命令行（导出供测试直接以 `docker exec -d` 模拟「内核崩溃后无人看管」）。 */
export function execArgv(ctl: string, command: string, timeoutMs: number): string[] {
  const seconds = Math.ceil(timeoutMs / 1000) + IN_SANDBOX_GRACE_SECONDS;
  return [
    SETSID,
    "-w",
    "/bin/sh",
    "-c",
    EXEC_WRAPPER,
    "capybara-exec",
    ctl,
    command,
    String(seconds),
    SYSTEM_PATH,
  ];
}

/**
 * 杀进程用的 shell 函数 `k <会话首进程>`：先按进程组杀它的直接子进程（`timeout` 自成一个进程组），再杀它自己的
 * 进程组与会话（没有 `pkill -s` 的系统上——只在测试机上——靠前两步）。
 */
const KILL_TREE =
  'k() { for t in $(pgrep -P "$1"); do kill -9 -"$t" 2>/dev/null; done; ' +
  'kill -9 -"$1" 2>/dev/null; pkill -9 -s "$1" 2>/dev/null; }; ';

/**
 * The forced pass `x <pattern>` over every exec whose command line matches: each match is stopped
 * (SIGSTOP) before any is killed, then its tree is killed as above. The exec's own process is the
 * outer `setsid -w` (a session leader, so setsid forks the wrapper and waits): were the wrapper
 * killed first, that parent would wake and exit with the signal number (9) as an ordinary exit
 * code, and the result would read as a command that failed rather than one that was killed
 * (plugins#184). Stopped, it cannot run until its own SIGKILL ends it, whatever order the matches
 * come in.
 */
const KILL_MATCHES =
  'x() { qs=$(pgrep -f -- "$1"); [ -n "$qs" ] || return 0; kill -STOP $qs 2>/dev/null; ' +
  'for q in $qs; do k "$q"; kill -9 "$q" 2>/dev/null; done; }; ';

/**
 * 杀掉经 exec 启动、仍在运行的全部命令（接手崩溃的前任时）：按命令行找到每个包装（会话首进程），
 * 按进程组与会话 SIGKILL。模式里的 `[.]` 让它匹配不到这个脚本自己的命令行。
 */
/**
 * Restricted operations run under the operation agent (`capybara-operation.py exec|native
 * capybara-exec <ctl>`): SIGTERM first lets the launcher end its whole supervised tree (a SIGKILL
 * of the supervisor would orphan restricted descendants), then the forced pass below runs. `$1`
 * is the control-path pattern; waits at most 10 s.
 */
const TERM_AGENTS =
  'g() { a="capybara-operation[.]py (exec|native) capybara-exec $1"; ' +
  'for q in $(pgrep -f -- "$a"); do kill -TERM "$q" 2>/dev/null; done; i=0; ' +
  'while pgrep -f -- "$a" >/dev/null && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; }; ';

const KILL_ALL_SCRIPT =
  `${KILL_TREE}${KILL_MATCHES}${TERM_AGENTS}g "/tmp/[.]capybara-exec-"; ` +
  'x "capybara-exec /tmp/[.]capybara-exec-"; exit 0';

/**
 * Kills the exec commands of the holders whose tags are the script's arguments (`killTagged`):
 * their control files are `/tmp/.capybara-exec-<tag>-<uuid>`, so the wrapper's command line
 * matches `capybara-exec /tmp/[.]capybara-exec-<tag>-<uuid> ` with the UUID's exact shape: a tag
 * that is a prefix of another (`ab` of `ab-cd`) never matches the other's commands, nor an
 * untagged command's UUID (tags are checked against `SANDBOX_TAG_RE` before they get here).
 * Other holders' commands keep running.
 */
const KILL_TAGGED_SCRIPT =
  `${KILL_TREE}${KILL_MATCHES}${TERM_AGENTS}u='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'; ` +
  // One graceful pass for every tag at once, so the wait stays within the kill budget.
  // (`w`, not `a`: `g` sets `a` for its own pattern)
  'w=$(printf "%s|" "$@" | sed "s/|$//"); g "/tmp/[.]capybara-exec-($w)-$u( |$)"; ' +
  'x "capybara-exec /tmp/[.]capybara-exec-($w)-$u( |$)"; exit 0';

/**
 * Kills every foreground execution whose control path ends with one operation's UUID, whatever
 * its tag (`revokeOperation`): the forced pass over the ordinary wrappers. Background executions
 * are stopped by their root-owned record (operations.ts).
 */
const KILL_OPERATION_SCRIPT = `${KILL_TREE}${KILL_MATCHES}x "capybara-exec /tmp/[.]capybara-exec-[a-z0-9-]+-$1( |$)"; exit 0`;

/** The control file of one exec: carries the holder's tag when there is one. */
export function execControlPath(tag?: string): string {
  if (tag !== undefined && !SANDBOX_TAG_RE.test(tag)) throw new Error("invalid sandbox tag");
  return tag === undefined
    ? `/tmp/.capybara-exec-${randomUUID()}`
    : `/tmp/.capybara-exec-${tag}-${randomUUID()}`;
}

/**
 * 杀掉 ctl 对应的命令：先留 `.kill` 标记，等会话 id，按进程组与会话 SIGKILL；再按命令行兜底。
 * 找到了会话 id（命令确实已启动）才删 `.kill` 标记；没找到时留着，防止包装稍后才启动。
 */
const KILL_SCRIPT =
  `${KILL_TREE}c=$1; : > "$c.kill" 2>/dev/null; i=0; ` +
  'while [ ! -s "$c.pid" ] && [ $i -lt 20 ]; do sleep 0.05; i=$((i+1)); done; ' +
  'p=$(cat "$c.pid" 2>/dev/null); ' +
  'if [ -n "$p" ]; then k "$p"; rm -f "$c.kill"; fi; ' +
  'for q in $(pgrep -f -- "capybara-exec $c"); do ' +
  'k "$q"; kill -9 "$q" 2>/dev/null; done; ' +
  'rm -f "$c.pid"; exit 0';

const READ_SCRIPT =
  'if [ ! -e "$1" ]; then exit 3; fi; if [ -d "$1" ]; then exit 4; fi; exec head -c "$2" -- "$1"';
const WRITE_SCRIPT = 'set -e; mkdir -p -- "$(dirname -- "$1")"; head -c "$2" > "$1"';
const STAT_SCRIPT = 'if [ ! -e "$1" ]; then exit 3; fi; exec stat -L -c "%s %F" -- "$1"';

/** `ms` 毫秒后调用 `fn`（本次调用内的短暂等待；用 AbortSignal.timeout，不用进程级定时器 API）。 */
function after(ms: number, fn: () => void): { cancel(): void } {
  const t = AbortSignal.timeout(ms);
  t.addEventListener("abort", fn, { once: true });
  return { cancel: () => t.removeEventListener("abort", fn) };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      t.cancel();
      reject(abortReason(signal));
    };
    const t = after(ms, () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The root-independent path checks (absolute, no `..` or empty segments, no control characters):
 * which roots a file call may reach is the kernel's (the container is the boundary: a cloud
 * device's scope is the whole instance).
 */
function checkPath(p: string): void {
  const errors = validateSandboxPathShape(p);
  if (errors.length > 0)
    throw new Error(`invalid sandbox path ${JSON.stringify(p)}: ${errors.join("; ")}`);
  // The provider's own operation records (root-owned, on the skills volume) are never a file
  // target, not even for the root-run skills write.
  if (p === RECORDS_VIEW || p.startsWith(`${RECORDS_VIEW}/`)) {
    throw new Error(`sandbox path ${JSON.stringify(p)} is reserved for the provider's records`);
  }
}

/** Where the sandbox user sees the provider's operation records (capybara-operation.py). */
const RECORDS_VIEW = "/skills/.capybara-ops";

interface RunOpts {
  cmd: string[];
  user: string;
  env?: string[];
  /**
   * Keep the image's PATH (the user's command, and the operation agent that runs one). Otherwise
   * the exec gets `PATH=SYSTEM_PATH` unless `env` sets its own PATH.
   */
  imagePath?: true;
  cwd?: string;
  stdin?: Uint8Array;
  /** stdout + stderr 合计最多收集的字节。 */
  maxOutputBytes: number;
  timeoutMs?: number;
  signal: AbortSignal;
  /** 超时 / 中止时杀进程（不给则只断开连接）。 */
  kill?: () => Promise<void>;
  /**
   * The handle whose instance the command must run in: checked against the container's fence
   * label first (a replacement under the same name answers `SandboxGoneError`, §5.3).
   */
  incarnation?: SandboxHandle;
}

/** 容器还在但没在运行（exec 返回 409）：由契约层先启动再重试一次。 */
class NotRunningError extends Error {
  constructor(container: string, opts: { cause: unknown }) {
    super(`sandbox container ${container} is not running`, opts);
    this.name = "NotRunningError";
  }
}

interface RunResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
}

/**
 * Builds the Docker `device-provider@1` provider (shared by the plugin's setup and the tests). `log` (the
 * extension's `ctx.log`) gets a warn when a kill falls back to restarting the container, which ends
 * every command in it.
 */
export function createDockerSandbox(
  cfg: DockerSandboxConfig,
  test: DockerSandboxTestOptions = {},
  log?: Pick<Logger, "warn">,
): DockerSandboxProvider {
  const api: DockerClient = createDockerClient(cfg.endpoint);
  const baseLabels = (name: string, role: string): Record<string, string> => ({
    ...test.labels,
    [LABEL]: "1",
    [LABEL_NAME]: name,
    [LABEL_ROLE]: role,
  });
  const enc = encodeURIComponent;

  // ---------- 资源 ----------

  /**
   * 建容器 / 卷 / 网络。socket 代理拒绝请求体里的任何非 ASCII 字节（Go 的 JSON 解码按 Unicode 折叠键名大小写，
   * `"Bindſ"` 会被当成 `Binds`），所以这里先把关：值里出现非 ASCII 直接报错，不转义（`\u` 同样被拒）。
   */
  const postCreate = async (path: string, opts: RequestOpts) => {
    const text = JSON.stringify(opts.body ?? null);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 正是要按 ASCII 范围判断
    if (/[^\x00-\x7f]/.test(text)) {
      throw new Error(
        `device-docker: ${path} request contains non-ASCII characters (image, names, labels, environment and allowHosts must be ASCII; use punycode for hostnames)`,
      );
    }
    return api.json("POST", path, opts);
  };

  const ignore =
    (...status: number[]) =>
    (e: unknown) => {
      if (!isStatus(e, ...status)) throw e;
    };

  /** 删除；对象「正在使用 / 正在删除」时稍等重试。 */
  const removeWithRetry = async (path: string, signal: AbortSignal) => {
    for (let i = 0; ; i++) {
      try {
        await api.json("DELETE", path, { signal });
        return;
      } catch (e) {
        if (isStatus(e, 404)) return;
        if (i >= 20 || !isStatus(e, 403, 409, 500)) throw e;
        await sleep(250, signal);
      }
    }
  };

  /**
   * Drops the instance under `name`: container, egress proxy, internal network and the proxy's
   * config volume, which belongs to the instance (never the file system's volumes).
   */
  const removeInstance = async (name: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const n = sandboxResourceNames(name);
    await Promise.all(
      [n.container, n.egress].map((c) =>
        api
          .json("DELETE", `/containers/${enc(c)}`, { query: { force: true }, signal })
          .catch(ignore(404, 409)),
      ),
    );
    await Promise.all([
      removeWithRetry(`/networks/${enc(n.network)}`, signal),
      removeWithRetry(`/volumes/${enc(n.egressConf)}`, signal),
    ]);
  };

  /**
   * Drops the file system under `name`: its two volumes. The only container that mounts them is
   * the instance of the same name (the kernel names both alike; a `sandbox@1` provider made
   * `cap-<conversationId>` with its volumes), so that instance is force-removed first: Docker
   * refuses to remove a volume a container (even a stopped one) still uses.
   */
  const destroyFileSystemByName = async (name: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!NAME_RE.test(name)) throw new Error(`invalid sandbox name: ${name}`);
    const n = sandboxResourceNames(name);
    await removeInstance(name, signal);
    await Promise.all([
      removeWithRetry(`/volumes/${enc(n.workspace)}`, signal),
      removeWithRetry(`/volumes/${enc(n.skills)}`, signal),
      removeWithRetry(`/volumes/${enc(n.svc)}`, signal),
      removeWithRetry(`/volumes/${enc(n.legacySvc)}`, signal),
    ]);
  };

  /**
   * Checks the two volumes of the file system `fsId`: `ok` when both exist and were made by this
   * plugin (role label); `unlabelled` names the volumes that exist without their role label (a
   * volume Docker created on its own for a missing mount source has none).
   */
  const checkFileSystem = async (
    fsId: string,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; unlabelled: string[] }> => {
    const n = sandboxResourceNames(fsId);
    const found = await Promise.all(
      (
        [
          [n.workspace, "workspace"],
          [n.skills, "skills"],
        ] as const
      ).map(async ([vol, role]) => {
        try {
          const v = await api.json<{ Labels: Record<string, string> | null }>(
            "GET",
            `/volumes/${enc(vol)}`,
            { signal },
          );
          return { vol, state: v.Labels?.[LABEL_ROLE] === role ? "ok" : "unlabelled" } as const;
        } catch (e) {
          if (isStatus(e, 404)) return { vol, state: "missing" } as const;
          throw e;
        }
      }),
    );
    return {
      ok: found.every((f) => f.state === "ok"),
      unlabelled: found.filter((f) => f.state === "unlabelled").map((f) => f.vol),
    };
  };

  /** Creates a volume unless one of that name exists already (idempotent by name). */
  /** Creates the volume unless it exists; true when this call made it. */
  const ensureVolume = async (
    body: { Name: string } & Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<boolean> => {
    try {
      await api.json("GET", `/volumes/${enc(body.Name)}`, { signal });
      return false;
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
    }
    await postCreate("/volumes/create", { body, signal });
    return true;
  };

  /**
   * The service state volume's create body: under `volumeDriver` the workspace volume's driver with
   * a size of {@link SERVICE_DISK_MB_MAX} MB at most (never more than the device's disk), so a
   * service cannot fill the host's disk; without it a plain local volume, like the workspace's.
   */
  const svcVolume = (fsName: string, limits: SandboxLimits) => ({
    Name: sandboxResourceNames(fsName).svc,
    Labels: baseLabels(fsName, "svc"),
    ...(cfg.volumeDriver !== undefined && {
      Driver: cfg.volumeDriver,
      DriverOpts: { size: `${Math.min(limits.diskMb, SERVICE_DISK_MB_MAX)}M` },
    }),
  });

  const pull = async (image: string, signal: AbortSignal) => {
    await api.json("POST", "/images/create", { query: { fromImage: image }, signal });
  };

  /**
   * Creates a container, pulling its image once when the daemon does not have it. A runtime the
   * daemon has not registered (runsc, the default, before gVisor is installed) is an error naming
   * the setting and the runc opt-out.
   */
  const createContainer = async (
    name: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    const go = () => postCreate("/containers/create", { query: { name }, body, signal });
    try {
      await go();
    } catch (e) {
      if (isStatus(e, 400) && /unknown or invalid runtime name/i.test((e as Error).message)) {
        throw new Error(unregisteredRuntimeMessage(cfg.runtime), { cause: e });
      }
      if (!(isStatus(e, 404) && /no such image/i.test((e as Error).message))) throw e;
      await pull(String(body.Image), signal);
      await go();
    }
  };

  const start = (container: string, signal: AbortSignal) =>
    api.json("POST", `/containers/${enc(container)}/start`, { signal }).catch(ignore(304));

  /** 恢复被 `docker pause` 冻结的容器（已经不是暂停状态时 Docker 回 409，算成功）。 */
  const unpause = (container: string, signal: AbortSignal) =>
    api.json("POST", `/containers/${enc(container)}/unpause`, { signal }).catch(ignore(409));

  const ensureSharedNetwork = async (signal: AbortSignal) => {
    try {
      await api.json("GET", `/networks/${enc(cfg.network)}`, { signal });
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
      await postCreate("/networks/create", {
        body: {
          Name: cfg.network,
          Driver: "bridge",
          // Containers on the shared network (the egress proxies) cannot reach each other.
          Options: { "com.docker.network.bridge.enable_icc": "false" },
          Labels: { ...test.labels, [LABEL]: "1", [LABEL_ROLE]: "shared-network" },
        },
        signal,
      }).catch(ignore(409));
    }
  };

  /** The engine check, once per provider (the engine does not change under a running kernel). */
  let engineChecked: Promise<void> | undefined;
  const checkEngine = (signal: AbortSignal) => {
    engineChecked ??= api
      .json<{ Version?: string }>("GET", "/version", { signal })
      .then((v) => {
        if (!engineSupported(String(v.Version ?? ""))) {
          throw new Error(
            `device-docker needs Docker Engine ${MIN_ENGINE_MAJOR} or newer (found ${String(v.Version)}): older bridge drivers keep a host gateway on the sandbox's internal network. Upgrade Docker.`,
          );
        }
      })
      .catch((e: unknown) => {
        engineChecked = undefined;
        throw e;
      });
    return engineChecked;
  };

  /**
   * Ensures the instance's internal network; `false` when it exists but was made by an earlier
   * version (a host gateway on the bridge), which only a recreate of the instance replaces.
   */
  const ensureInternalNetwork = async (name: string, signal: AbortSignal): Promise<boolean> => {
    const n = sandboxResourceNames(name);
    try {
      const existing = await api.json<{ Options?: Record<string, string> | null }>(
        "GET",
        `/networks/${enc(n.network)}`,
        { signal },
      );
      return internalNetworkHardened(existing.Options);
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
      await checkEngine(signal);
      await postCreate("/networks/create", {
        body: internalNetworkCreateBody(name, baseLabels(name, "network")),
        signal,
      }).catch(ignore(409));
      return true;
    }
  };

  /** 等出站代理开始监听（在代理容器里请求它的 /healthz）。 */
  const waitEgressReady = async (container: string, signal: AbortSignal) => {
    for (let i = 0; ; i++) {
      const r = await run(container, {
        cmd: ["wget", "-q", "-O", "-", `http://127.0.0.1:${PROXY_PORT}/healthz`],
        user: "",
        // the egress proxy's own image (nothing in the sandbox writes there)
        imagePath: true,
        maxOutputBytes: 1024,
        signal,
      }).catch((e: unknown) => {
        if (signal.aborted) throw abortReason(signal);
        if (i >= 50) throw e;
        return null;
      });
      if (r?.exitCode === 0) return;
      if (i >= 50) throw new Error("sandbox egress proxy did not become ready");
      await sleep(100, signal);
    }
  };

  /** The ranges every egress proxy refuses on top of the closed classes (current config). */
  const egressDenied = () => [...(cfg.deniedCidrs ?? []), ...hostDeniedCidrs(cfg.endpoint)];

  /**
   * Whether the instance's egress config volume exists and was made by this plugin (role label);
   * a volume Docker created on its own for a missing mount source has none and does not count.
   */
  const egressConfOk = async (name: string, signal: AbortSignal): Promise<boolean> => {
    try {
      const v = await api.json<{ Labels: Record<string, string> | null }>(
        "GET",
        `/volumes/${enc(sandboxResourceNames(name).egressConf)}`,
        { signal },
      );
      return v.Labels?.[LABEL_ROLE] === "egress-conf";
    } catch (e) {
      if (isStatus(e, 404)) return false;
      throw e;
    }
  };

  /**
   * Creates and starts the egress proxy (on the shared network and the sandbox's internal one).
   * With `control` it mounts the instance's config volume at /config (the list a previous in-place
   * change left there wins over the environment) and a tmpfs for its control socket.
   */
  const createEgress = async (
    name: string,
    mode: ProxyMode,
    allowHosts: string[],
    signal: AbortSignal,
    mayExist = false,
    control = false,
    fence = 0,
  ) => {
    const n = sandboxResourceNames(name);
    const made = createContainer(
      n.egress,
      {
        Image: cfg.egressProxyImage,
        Env: egressProxyEnv(
          mode,
          allowHosts,
          test.egressTestHosts,
          egressDenied(),
          test.egressTestResolve,
          fence,
        ),
        Labels: {
          ...baseLabels(name, "egress"),
          [LABEL_EGRESS_MODE]: mode,
          [LABEL_ALLOW]: JSON.stringify(allowHosts),
          [LABEL_FENCE]: String(fence),
          ...(control && { [LABEL_CONTROL]: CONTROL_VERSION }),
        },
        HostConfig: {
          NetworkMode: cfg.network,
          Init: true,
          ReadonlyRootfs: true,
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges:true"],
          Memory: 128 * MIB,
          MemorySwap: 128 * MIB,
          NanoCpus: 500_000_000,
          PidsLimit: 128,
          ...(control && {
            // uid 1000 = the image's node user; only processes in this container reach the socket
            Tmpfs: {
              [EGRESS_CONTROL_DIR]: "rw,noexec,nosuid,nodev,size=64k,uid=1000,gid=1000,mode=0700",
            },
            Mounts: [{ Type: "volume", Source: n.egressConf, Target: EGRESS_CONFIG_DIR }],
          }),
        },
        NetworkingConfig: { EndpointsConfig: { [cfg.network]: {}, [n.network]: {} } },
      },
      signal,
    );
    await (mayExist ? made.catch(ignore(409)) : made);
    // The volume may have gone between the caller's check and the create, in which case Docker
    // made an empty, unlabelled one for the mount and the proxy would start from the environment
    // (the create-time list): drop that container and volume before anything starts.
    if (control && !(await egressConfOk(name, signal))) {
      await api
        .json("DELETE", `/containers/${enc(n.egress)}`, { query: { force: true }, signal })
        .catch(ignore(404));
      await removeUnlabelledConf(name, signal);
      return false;
    }
    await start(n.egress, signal);
    await waitEgressReady(n.egress, signal);
    return true;
  };

  /** Removes `<name>-egress-conf` only when it lacks the role label (one Docker made on its own). */
  const removeUnlabelledConf = async (name: string, signal: AbortSignal) => {
    const vol = sandboxResourceNames(name).egressConf;
    const v = await api
      .json<{ Labels: Record<string, string> | null }>("GET", `/volumes/${enc(vol)}`, { signal })
      .catch((e: unknown) => {
        if (isStatus(e, 404)) return null;
        throw e;
      });
    if (v !== null && v.Labels?.[LABEL_ROLE] !== "egress-conf") {
      await removeWithRetry(`/volumes/${enc(vol)}`, signal);
    }
  };

  /**
   * Whether the egress proxy image takes in-place list changes (its image label
   * `dev.capybara.sandbox.egress-control=2`, set by egress-proxy/Dockerfile). A deployment's own
   * older build lacks it: its instances are made without the control (the proxy swap and recreate
   * paths), never with a control the proxy cannot answer. The image is pulled when missing.
   */
  const egressImageHasControl = async (signal: AbortSignal): Promise<boolean> =>
    (await configuredEgressImage(signal)).control;

  /**
   * The configured egress proxy image as the daemon has it now: its id and whether it carries this
   * version's egress control. The image is pulled when missing; a failure throws.
   */
  const configuredEgressImage = async (
    signal: AbortSignal,
  ): Promise<{ id: string | undefined; control: boolean }> => {
    // the socket proxy allows the image reference in the path as is (slashes included)
    const path = `/images/${cfg.egressProxyImage}/json`;
    type Img = { Id?: string; Config?: { Labels?: Record<string, string> | null } };
    const inspectImage = () => api.json<Img>("GET", path, { signal });
    let img: Img;
    try {
      img = await inspectImage();
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
      await pull(cfg.egressProxyImage, signal);
      img = await inspectImage();
    }
    return {
      id: typeof img.Id === "string" && img.Id !== "" ? img.Id : undefined,
      control: hasControl(img.Config?.Labels),
    };
  };

  type ProxyContainer = {
    Image?: string;
    State: { Running: boolean; Paused?: boolean };
    Config: { Labels: Record<string, string> | null; Image?: string };
  };

  /** Whether a proxy container (as inspected) runs another image than the configured one. */
  const proxyStale = (c: ProxyContainer, configured: { id: string | undefined }): boolean =>
    proxyImageStale(
      { id: c.Image || undefined, ref: c.Config.Image },
      { id: configured.id, ref: cfg.egressProxyImage },
    );

  /**
   * On resume the egress proxy (and the internal network) must exist and run; `false` when only a
   * recreate of the instance can give it a network no wider than the one last applied. A lost
   * proxy of an instance without the control label is rebuilt with the mode and hosts recorded on
   * the sandbox container (its lower bound). With the control label (`control`) the labels may be
   * wider than the list in force (an in-place narrowing), so a lost proxy is rebuilt only on the
   * instance's config volume, which holds the list in force; without that volume, or with a proxy
   * that lacks the control (made by an earlier version), the answer is `false`.
   */
  const ensureEgressRunning = async (
    name: string,
    mode: ProxyMode,
    allowHosts: string[],
    signal: AbortSignal,
    control = false,
    /** The instance's create-time token, for a proxy rebuilt without a config file (§5.2). */
    fence = 0,
  ): Promise<boolean> => {
    const n = sandboxResourceNames(name);
    await ensureSharedNetwork(signal);
    // an internal network of an earlier version keeps a host gateway: only a recreate replaces it
    if (!(await ensureInternalNetwork(name, signal))) return false;
    // a lost proxy is made again (from the config volume when the instance has the control: never
    // from the possibly wider labels when that volume is gone)
    const remake = async (): Promise<boolean> => {
      if (control && !(await egressConfOk(name, signal))) return false;
      // An image without this version's control would ignore the config volume and start from the
      // create-time labels, which may be wider than the list in force: only a recreate (which
      // builds without the control) gives the instance a network then.
      if (control && !(await egressImageHasControl(signal))) return false;
      // a concurrent auto-start may create it at the same moment: a name conflict is fine
      try {
        return await createEgress(name, mode, allowHosts, signal, true, control, fence);
      } catch (e) {
        if (control && !signal.aborted && !(await egressRunning(name, signal))) return false;
        throw e;
      }
    };
    const inspectProxy = async (): Promise<ProxyContainer | null> => {
      try {
        return await api.json<ProxyContainer>("GET", `/containers/${enc(n.egress)}/json`, {
          signal,
        });
      } catch (e) {
        if (!isStatus(e, 404)) throw e;
        return null;
      }
    };
    const c = await inspectProxy();
    if (c === null) return remake();
    if (control && !hadControl(c.Config.Labels)) return false;
    // A proxy on another image than the configured one (an older build, or an earlier build under
    // the same tag) is replaced: only the proxy container, on the same config volume and networks,
    // with the instance's create-time token (a config file on the volume carries the token in
    // force and wins). The configured image is resolved (pulled when missing) before anything is
    // removed, so a failure there leaves the running proxy as it is.
    const configured = await configuredEgressImage(signal);
    if (proxyStale(c, configured)) {
      // a concurrent use may have replaced it already: never remove a proxy on the current image
      const again = await inspectProxy();
      if (again !== null && proxyStale(again, configured)) {
        await api
          .json("DELETE", `/containers/${enc(n.egress)}`, { query: { force: true }, signal })
          .catch(ignore(404));
      }
      return remake();
    }
    if (c.State.Paused) await unpause(n.egress, signal);
    const running = c.State.Running;
    if (!running) {
      try {
        await start(n.egress, signal);
        await waitEgressReady(n.egress, signal);
      } catch (e) {
        // A proxy with the control that cannot start (its config file unreadable, say) stops
        // rather than guess its list: only a recreate gives the instance a network again.
        if (control && !signal.aborted && !(await egressRunning(name, signal))) return false;
        throw e;
      }
    }
    return true;
  };

  /** Whether the egress proxy container runs (false when it exited or is missing). */
  const egressRunning = async (name: string, signal: AbortSignal): Promise<boolean> => {
    try {
      const c = await api.json<{ State: { Running: boolean } }>(
        "GET",
        `/containers/${enc(sandboxResourceNames(name).egress)}/json`,
        { signal },
      );
      return c.State.Running;
    } catch (e) {
      if (isStatus(e, 404)) return false;
      throw e;
    }
  };

  /**
   * Throws `SandboxGoneError` unless the sandbox container under `h.id` is the incarnation `h`
   * names (its fence label, §5.3); a missing container is gone too.
   */
  const checkIncarnation = async (h: SandboxHandle, signal: AbortSignal): Promise<void> => {
    let labels: Record<string, string> | null;
    try {
      const c = await api.json<{ Config: { Labels: Record<string, string> | null } }>(
        "GET",
        `/containers/${enc(h.id)}/json`,
        { signal },
      );
      labels = c.Config.Labels;
    } catch (e) {
      if (isStatus(e, 404)) {
        throw new SandboxGoneError(`sandbox container ${h.id} no longer exists`, { cause: e });
      }
      throw e;
    }
    if (!sameIncarnation(h, labels)) {
      throw new SandboxGoneError(
        `sandbox container ${h.id} was replaced (fence ${String(labelFence(labels))}, the handle names ${String(handleFence(h))})`,
      );
    }
  };

  /**
   * The fence token the instance under `name` holds, as far as it can be read: the sandbox
   * container's create label and, with `proxy`, its running proxy's own token (raised by each
   * in-place apply); null when no instance runs there or none carries a token.
   */
  const instanceFence = async (
    name: string,
    signal: AbortSignal,
    proxy: boolean,
  ): Promise<number | null> => {
    const n = sandboxResourceNames(name);
    let best: number | null = null;
    for (const c of [n.container, n.egress]) {
      try {
        const r = await api.json<{ Config: { Labels: Record<string, string> | null } }>(
          "GET",
          `/containers/${enc(c)}/json`,
          { signal },
        );
        const f = labelFence(r.Config.Labels);
        if (f !== null) best = Math.max(best ?? 0, f);
      } catch (e) {
        if (!isStatus(e, 404)) throw e;
      }
    }
    if (proxy && (await egressRunning(name, signal))) {
      // a proxy without this version's control answers no token (or no status): its labels count
      const st = await egressControl(name, "status", undefined, signal).catch(() => null);
      const f = st?.fence;
      if (typeof f === "number" && Number.isSafeInteger(f)) best = Math.max(best ?? 0, f);
    }
    return best;
  };

  /** Refuses a lifecycle call whose token is lower than the instance's under `name`. */
  const refuseStale = async (
    name: string,
    op: string,
    token: number | undefined,
    signal: AbortSignal,
    proxy: boolean,
  ): Promise<void> => {
    if (token === undefined) return;
    const current = await instanceFence(name, signal, proxy);
    if (current !== null && current > token) {
      throw new StaleFenceError(
        `device-docker: the instance ${name} holds fence ${current}; ${op} carries ${token}`,
        { current },
      );
    }
  };

  // ---------- exec ----------

  /** The exec's environment: the system PATH unless the caller keeps the image's or sets one. */
  const execEnv = (o: RunOpts): string[] | undefined => {
    if (o.imagePath || o.env?.some((e) => e.startsWith("PATH="))) return o.env;
    return [`PATH=${SYSTEM_PATH}`, ...(o.env ?? [])];
  };

  /** 在容器里跑一条命令（劫持连接收多路复用的输出）。容器不在抛 SandboxGoneError。 */
  async function run(container: string, o: RunOpts): Promise<RunResult> {
    o.signal.throwIfAborted();
    if (o.incarnation !== undefined && handleFence(o.incarnation) !== undefined) {
      await checkIncarnation(o.incarnation, o.signal);
    }
    const startedAt = Date.now();
    let execId: string;
    const env = execEnv(o);
    try {
      const r = await api.json<{ Id: string }>("POST", `/containers/${enc(container)}/exec`, {
        body: {
          AttachStdin: o.stdin !== undefined,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Cmd: o.cmd,
          ...(o.user !== "" && { User: o.user }),
          ...(env && { Env: env }),
          ...(o.cwd !== undefined && { WorkingDir: o.cwd }),
        },
        signal: o.signal,
      });
      execId = r.Id;
    } catch (e) {
      if (isStatus(e, 404)) {
        throw new SandboxGoneError(`sandbox container ${container} no longer exists`, { cause: e });
      }
      if (isStatus(e, 409)) throw new NotRunningError(container, { cause: e });
      throw e;
    }

    let socket: Duplex;
    try {
      socket = await api.hijack(`/exec/${execId}/start`, { Detach: false, Tty: false }, o.signal);
    } catch (e) {
      if (isStatus(e, 404)) {
        throw new SandboxGoneError(`sandbox container ${container} no longer exists`, { cause: e });
      }
      // exec 建好之后、启动之前容器停了
      if (isStatus(e, 409)) throw new NotRunningError(container, { cause: e });
      if (!o.signal.aborted) throw e;
      // 启动请求已发出才被中止：命令可能已经在跑，照样杀掉
      await o.kill?.().catch(() => undefined);
      return {
        exitCode: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        truncated: false,
        timedOut: false,
        aborted: true,
      };
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let used = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let stopping = false;
    const demux = new StreamDemuxer((kind, data) => {
      const room = o.maxOutputBytes - used;
      if (data.byteLength > room) truncated = true;
      if (room <= 0) return;
      const keep = data.byteLength > room ? data.subarray(0, room) : data;
      used += keep.byteLength;
      (kind === 1 ? out : err).push(Buffer.from(keep));
    });

    const ended = new Promise<Error | null>((resolve) => {
      socket.on("data", (c: Buffer) => demux.push(c));
      socket.on("error", (e) => resolve(e));
      socket.on("close", () => resolve(null));
      socket.on("end", () => {
        socket.destroy();
        resolve(null);
      });
    });

    let grace: { cancel(): void } | undefined;
    let killing: Promise<void> | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      const cut = () => {
        grace = after(KILL_GRACE_MS, () => socket.destroy());
      };
      if (o.kill)
        killing = o
          .kill()
          .catch(() => undefined)
          .finally(cut);
      else socket.destroy();
    };
    const timer =
      o.timeoutMs === undefined
        ? undefined
        : after(o.timeoutMs, () => {
            timedOut = true;
            stop();
          });
    const onAbort = () => {
      aborted = true;
      stop();
    };
    o.signal.addEventListener("abort", onAbort, { once: true });
    if (o.signal.aborted) onAbort();

    if (o.stdin !== undefined && o.stdin.byteLength > 0) socket.write(o.stdin);

    const streamError = await ended;
    // 杀进程（或退而重启容器）完成后才返回：调用方接着用沙箱时它已可用
    await killing;
    timer?.cancel();
    grace?.cancel();
    o.signal.removeEventListener("abort", onAbort);
    const result = {
      stdout: Buffer.concat(out),
      stderr: Buffer.concat(err),
      truncated,
      timedOut,
      aborted,
    };
    if (timedOut || aborted) return { ...result, exitCode: null };
    if (streamError) throw streamError;

    // 输出流结束后取退出码（进程可能还差一点才被记为已退出）。一直等到命令的超时为止（没有超时的
    // 文件操作最多等 EXIT_WAIT_MS）；到点还在跑就杀掉并按超时返回，绝不返回看起来像「被中止」的结果。
    const deadline =
      o.timeoutMs !== undefined ? startedAt + o.timeoutMs : Date.now() + EXIT_WAIT_MS;
    try {
      for (;;) {
        const s = await api.json<{ Running: boolean; ExitCode: number | null }>(
          "GET",
          `/exec/${execId}/json`,
          { signal: AbortSignal.any([o.signal, AbortSignal.timeout(10_000)]) },
        );
        if (!s.Running) return { ...result, exitCode: s.ExitCode };
        if (Date.now() >= deadline) {
          if (!o.kill) throw new Error("sandbox command did not report an exit status");
          await o.kill().catch(() => undefined);
          return { ...result, timedOut: true, exitCode: null };
        }
        await sleep(50, o.signal);
      }
    } catch (e) {
      // 输出都收齐了才被中止：按「执行中被中止」返回（进程若还在就杀掉）
      if (o.signal.aborted) {
        await o.kill?.().catch(() => undefined);
        return { ...result, aborted: true, exitCode: null };
      }
      throw e;
    }
  }

  /**
   * 杀掉一条命令。杀进程用的 exec 本身失败时（如进程数已到上限，连 sh 都起不来）退而重启整个容器：
   * 文件都在卷上，/tmp 清空、沙箱里其余进程也一并结束，这是可以接受的代价。
   */
  const killer = (container: string, ctl: string) => () =>
    // 杀进程不受调用方 signal 影响（它往往正是已中止的那个）
    killOrRestart(container, ["/bin/sh", "-c", KILL_SCRIPT, "capybara-kill", ctl]);

  /**
   * 跑杀进程脚本；脚本起不来就重启容器。`signal`（给了时）与自己的超时合并：接手前任时（killAll）传持锁方的
   * signal，锁丢失就停下，不与新的持锁方同时动这个容器；单条命令超时 / 中止后的杀进程不传（那个 signal 往往
   * 正是已中止的）。
   */
  const killOrRestart = async (container: string, cmd: string[], signal?: AbortSignal) => {
    const within = (ms: number) =>
      signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
    const ok = await run(container, {
      cmd,
      user: SANDBOX_USER,
      maxOutputBytes: 4096,
      signal: within(15_000),
    }).then(
      (r) => r.exitCode === 0 && !r.aborted,
      () => false,
    );
    if (ok) return;
    signal?.throwIfAborted();
    log?.warn(
      "device-docker: the kill command could not run; restarting the container, which also ends other commands in it",
      { container },
    );
    await api.json("POST", `/containers/${enc(container)}/restart`, {
      query: { t: 0 },
      signal: within(60_000),
    });
    await initRecords(container);
  };

  /**
   * Root step at every instance start (create, resume, restart fallback): ensures the operation
   * record directory and prunes expired records and spools. An image without the operation
   * runtime simply has nothing to prune.
   */
  async function initRecords(container: string): Promise<void> {
    const body = Buffer.from("2\n{}");
    await run(container, {
      cmd: ["/usr/bin/python3", "-I", OPERATION_AGENT, "init"],
      user: ROOT_USER,
      stdin: body,
      maxOutputBytes: 1 << 20,
      signal: AbortSignal.timeout(60_000),
    }).catch(() => undefined);
  }

  /** 文件操作：以沙箱用户（写 /skills 时以 root 经可写挂载）跑一个小脚本。 */
  const fileOp = async (
    h: SandboxHandle,
    o: Omit<RunOpts, "signal" | "kill">,
    signal: AbortSignal,
  ): Promise<RunResult> => {
    const r = await autoStart(h, signal, () => run(h.id, { ...o, signal, incarnation: h }));
    if (r.aborted) throw abortReason(signal);
    return r;
  };

  /**
   * Runs `LIST_SCRIPT` in the container as the sandbox user, under the in-container time limit
   * (`timeout -s KILL`): links resolve in the container, never on the host. A stopped container is
   * started first; an abort returns at once (the read-only script ends at its time limit at worst).
   */
  const listOp = (
    h: SandboxHandle,
    op: "list" | "scan",
    path: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<RunResult> =>
    fileOp(
      h,
      {
        cmd: [
          "timeout",
          "-s",
          "KILL",
          String(LIST_TIMEOUT_SECONDS),
          "python3",
          "-I",
          "-c",
          LIST_SCRIPT,
          op,
          path,
          String(limit),
        ],
        user: SANDBOX_USER,
        env: [`PATH=${LIST_PATH}`],
        maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
      },
      signal,
    );

  /**
   * 契约的「自动启动」：容器还在但被停了（宿主机 / 守护进程重启、休眠扫描停了它却没记下 suspended……）时，
   * 先按 resume 的做法（出站代理、网络就位）启动，再重试一次。已不在 → SandboxGoneError。
   */
  async function autoStart<T>(h: SandboxHandle, signal: AbortSignal, fn: () => Promise<T>) {
    await healEgress(h, signal);
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof NotRunningError)) throw e;
      if ((await resume(h, signal)) === "gone") {
        throw new SandboxGoneError(`sandbox container ${h.id} no longer exists`, { cause: e });
      }
      return await fn();
    }
  }

  /**
   * Before a use of a running instance: its egress proxy must run, on the configured image, for
   * every network mode (open public included). A proxy that is missing, stopped or on another
   * image is made again in place ({@link ensureEgressRunning}), the sandbox container untouched;
   * one that only a recreate can give a network no wider than the last applied answers
   * `SandboxGoneError` (the kernel recreates the instance on the same files). A stopped or missing
   * sandbox container is left to the resume that follows.
   */
  async function healEgress(h: SandboxHandle, signal: AbortSignal): Promise<void> {
    let c: { State: { Running: boolean }; Config: { Labels: Record<string, string> | null } };
    try {
      c = await api.json("GET", `/containers/${enc(h.id)}/json`, { signal });
    } catch (e) {
      if (isStatus(e, 404)) return;
      throw e;
    }
    if (!c.State.Running) return;
    const labels = c.Config.Labels ?? {};
    if (!sameIncarnation(h, labels)) return;
    const net = labelNetwork(labels);
    if (net === null || net.mode === "none") return;
    let proxy: ProxyContainer | null = null;
    try {
      proxy = await api.json<ProxyContainer>(
        "GET",
        `/containers/${enc(sandboxResourceNames(h.id).egress)}/json`,
        { signal },
      );
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
    }
    if (proxy?.State.Running && !proxyStale(proxy, await configuredEgressImage(signal))) return;
    const ok = await ensureEgressRunning(
      h.id,
      net.mode,
      net.allowHosts,
      signal,
      hadControl(labels),
      labelFence(labels) ?? 0,
    );
    if (!ok) throw new SandboxGoneError(`the egress proxy of ${h.id} cannot be rebuilt in place`);
  }

  /**
   * Runs the egress proxy's control client (`node /app/proxy.mjs control <op>`, as the image's
   * user, through the Docker exec API; the sandbox cannot reach the control socket) and returns its
   * parsed reply. A non-zero exit, a timeout, an abort or an unreadable reply throws.
   */
  const egressControl = async (
    name: string,
    op: "apply" | "status" | "refusals",
    input: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const r = await run(sandboxResourceNames(name).egress, {
      cmd: ["node", "/app/proxy.mjs", "control", op],
      user: EGRESS_USER,
      // the egress proxy's own image (nothing in the sandbox writes there)
      imagePath: true,
      // apply: `{ config, fence }`, refusals: `{ tag }` as one JSON line on stdin
      ...(op !== "status" && { stdin: Buffer.from(`${JSON.stringify(input)}\n`) }),
      maxOutputBytes: 64 * 1024,
      timeoutMs: EGRESS_APPLY_TIMEOUT_MS,
      signal,
    });
    if (r.aborted) throw abortReason(signal);
    const out = r.stdout.toString("utf8").trim();
    let reply: Record<string, unknown> | null = null;
    try {
      reply = JSON.parse(out.slice(out.lastIndexOf("\n") + 1)) as Record<string, unknown>;
    } catch {
      reply = null;
    }
    if (reply?.code === "stale-fence") {
      const current = typeof reply.fence === "number" ? reply.fence : undefined;
      throw new StaleFenceError(
        `device-docker: the egress proxy refused a stale ${op}: it holds fence ${String(current)}`,
        current === undefined ? undefined : { current },
      );
    }
    if (r.timedOut || r.exitCode !== 0 || reply === null || reply.ok !== true) {
      const why =
        typeof reply?.error === "string"
          ? reply.error
          : r.timedOut
            ? "timed out"
            : stderrOf(r) || `exit code ${String(r.exitCode)}`;
      throw new Error(`device-docker: the egress proxy's control ${op} failed: ${why}`);
    }
    return reply;
  };

  /**
   * `update` for allowlist to a non-empty allowlist on an instance with the egress control: hands
   * the proxy the new list (and the current denied ranges) through its control socket. The proxy
   * writes it to the config volume, swaps it, closes every connection the new list does not cover
   * and only then answers with the list's digest; `"updated"` only on the expected digest, any
   * failure throws (the kernel then recreates the instance). A suspended instance has its proxy
   * started for the call and stopped again, so the volume holds the new list for the next resume.
   */
  const applyInPlace = async (
    h: SandboxHandle,
    c: { State: { Running: boolean } },
    labels: Record<string, string>,
    plan: InstancePlan,
    signal: AbortSignal,
    token: number,
  ): Promise<"updated" | "recreate"> => {
    const from = labelNetwork(labels);
    if (from === null || from.mode !== "allowlist") return "recreate";
    // the proxy must run, rebuilt only from the config volume when lost (else recreate)
    if (
      !(await ensureEgressRunning(
        h.id,
        "allowlist",
        from.allowHosts,
        signal,
        true,
        labelFence(labels) ?? 0,
      ))
    ) {
      return "recreate";
    }
    const sent = { mode: "allowlist", hosts: [...plan.allowHosts], deniedCidrs: egressDenied() };
    // The kernel's fence token orders the holders (device update fencing design §5.1): the proxy
    // refuses a token lower than the one it applied last (`StaleFenceError`, nothing changed), and
    // stores token and list in one step, so a holder that lost its lease never lands a list after
    // a newer holder's.
    const reply = await egressControl(h.id, "apply", { config: sent, fence: token }, signal);
    if (reply.digest !== egressAllowDigest(sent)) {
      throw new Error(
        "device-docker: the egress proxy acknowledged a different list than the one sent",
      );
    }
    if (!c.State.Running) {
      await api
        .json("POST", `/containers/${enc(sandboxResourceNames(h.id).egress)}/stop`, {
          query: { t: STOP_SECONDS },
          signal,
        })
        .catch(ignore(304, 404));
    }
    return "updated";
  };

  async function resume(h: SandboxHandle, signal: AbortSignal): Promise<"resumed" | "gone"> {
    signal.throwIfAborted();
    let c: {
      State: { Running: boolean; Paused?: boolean };
      Config: { Labels: Record<string, string> | null };
    };
    try {
      c = await api.json("GET", `/containers/${enc(h.id)}/json`, { signal });
    } catch (e) {
      if (isStatus(e, 404)) return "gone";
      throw e;
    }
    const labels = c.Config.Labels ?? {};
    // a replacement under the same name is not the instance the handle names (§5.3)
    if (!sameIncarnation(h, labels)) return "gone";
    // made before services ran as their own user: recreated on the current image (LABEL_SERVICES)
    if (labels[LABEL_SERVICES] !== SERVICES_VERSION) return "gone";
    // A container without this contract's labels resumes with no network (the kernel replaces it
    // on use, since its applied limits are unknown).
    const net = labelNetwork(labels) ?? { mode: "none", allowHosts: [] };
    const control = hadControl(labels);
    // An open-public instance made before refuseOpenNetwork was turned on is not started again:
    // "gone" makes the kernel recreate it under the current rule (create then refuses or builds
    // the allowlist). Auto-start goes through here too, so exec answers SandboxGoneError.
    if (net.mode === "open-public" && cfg.refuseOpenNetwork) return "gone";
    // An internal network made by an earlier version (a host gateway on the bridge) answers
    // "gone" as well: the kernel recreates the instance on the same files with a hardened one.
    // A lost proxy of an instance with the egress control and no config volume answers "gone" too:
    // never rebuilt from the create-time labels, which may be wider than the list last applied.
    if (
      net.mode !== "none" &&
      !(await ensureEgressRunning(
        h.id,
        net.mode,
        net.allowHosts,
        signal,
        control,
        labelFence(labels) ?? 0,
      ))
    )
      return "gone";
    try {
      // A `docker pause`d container still reports Running, but exec answers 409: unpause it.
      if (c.State.Paused) await unpause(h.id, signal);
      else if (!c.State.Running) await start(h.id, signal);
    } catch (e) {
      if (isStatus(e, 404)) return "gone";
      throw e;
    }
    if (!c.State.Running) await initRecords(h.id);
    return "resumed";
  }

  const stderrOf = (r: RunResult) => r.stderr.toString("utf8").trim().slice(0, 500);

  /**
   * The ordinary exec: the command runs through the wrapper (`execArgv`) under `ctl`; `prefix`
   * (the operation agent's admission check, Full access only) execs that wrapper unchanged.
   */
  const execWith = async (
    h: SandboxHandle,
    args: Omit<Parameters<DeviceProvider["exec"]>[1], "actor">,
    ctl: string,
    prefix: string[] = [],
    nonce?: string,
  ): Promise<ExecResult> => {
    args.signal.throwIfAborted();
    const env: string[] = [];
    for (const [k, v] of Object.entries(args.env ?? {})) {
      if (!ENV_KEY_RE.test(k)) throw new Error(`invalid environment variable name: ${k}`);
      env.push(`${k}=${v}`);
    }
    // The admission agent removes it before exec: the command can never echo it back.
    if (nonce !== undefined) env.push(`CAPYBARA_ADMISSION_NONCE=${nonce}`);
    const r = await autoStart(h, args.signal, () =>
      run(h.id, {
        // The admission agent checks for a literal `setsid` and execs /usr/bin/setsid itself.
        cmd:
          prefix.length > 0
            ? [...prefix, "setsid", ...execArgv(ctl, args.command, args.timeoutMs).slice(1)]
            : execArgv(ctl, args.command, args.timeoutMs),
        user: SANDBOX_USER,
        env,
        imagePath: true,
        cwd: args.cwd ?? "/workspace",
        maxOutputBytes: args.maxOutputBytes,
        timeoutMs: args.timeoutMs,
        signal: args.signal,
        kill: killer(h.id, ctl),
        incarnation: h,
      }),
    );
    // The admission prefix refused before the command started: its only output is the refusal
    // frame (operations.ts maps it), with exit code 125.
    if (prefix.length > 0 && r.exitCode === 125 && r.stdout[0] === 0x52) {
      const refused = refusedFrame(r.stdout, nonce ?? "");
      if (refused === "cancelled") {
        return { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: false };
      }
      if (refused) throw refused;
    }
    return {
      exitCode: r.exitCode,
      stdout: decodeOutput(r.stdout, r.truncated),
      stderr: decodeOutput(r.stderr, r.truncated),
      truncated: r.truncated,
      timedOut: r.timedOut,
    };
  };

  const userOf = (u: "sandbox" | "root") => (u === "root" ? ROOT_USER : SANDBOX_USER);

  const transport: OperationTransport = {
    run: (h, o) =>
      autoStart(h, o.signal, () =>
        run(h.id, {
          ...o,
          user: userOf(o.user),
          cwd: "/",
          imagePath: true,
          ...(o.kill && { kill: o.kill }),
          incarnation: h,
        }),
      ),
    async runIfRunning(h, o) {
      try {
        return await run(h.id, {
          ...o,
          user: userOf(o.user),
          cwd: "/",
          imagePath: true,
          incarnation: h,
        });
      } catch (e) {
        if (e instanceof NotRunningError) return "not-running";
        throw e;
      }
    },
    execFull: (h, args, ctl, prefix, nonce) => execWith(h, args, ctl, prefix, nonce),
    taggedProxyEnv: (h, tag) => taggedProxyEnv(h.id, tag),
    async takeRefusals(h, tag, signal) {
      return (await egressControl(h.id, "refusals", { tag }, signal)).refusals;
    },
    async appliedNetwork(h, signal) {
      let labels: Record<string, string>;
      try {
        const c = await api.json<{ Config: { Labels: Record<string, string> | null } }>(
          "GET",
          `/containers/${enc(h.id)}/json`,
          { signal },
        );
        labels = c.Config.Labels ?? {};
      } catch (e) {
        if (isStatus(e, 404)) {
          throw new SandboxGoneError(`sandbox container ${h.id} no longer exists`, { cause: e });
        }
        throw e;
      }
      if (!sameIncarnation(h, labels)) {
        throw new SandboxGoneError(`sandbox container ${h.id} was replaced`);
      }
      const net = labelNetwork(labels);
      // The labels hold the create-time list; an allowlist with the egress control may have been
      // changed in place since, so the list in force is the proxy's own.
      if (net === null || net.mode !== "allowlist" || !hadControl(labels)) return net;
      const status = () => egressControl(h.id, "status", undefined, signal);
      let reply: Record<string, unknown>;
      try {
        reply = await status();
      } catch (e) {
        // a stopped or lost proxy: start only the proxy (rebuilt only from its volume), never
        // the sandbox container
        if (!(e instanceof NotRunningError) && !(e instanceof SandboxGoneError)) throw e;
        if (
          !(await ensureEgressRunning(
            h.id,
            "allowlist",
            net.allowHosts,
            signal,
            true,
            labelFence(labels) ?? 0,
          ))
        ) {
          throw new SandboxGoneError(`the egress proxy of ${h.id} cannot be rebuilt`, { cause: e });
        }
        reply = await status();
      }
      const hosts = reply.hosts;
      if (
        reply.mode !== "allowlist" ||
        !Array.isArray(hosts) ||
        !hosts.every((x): x is string => typeof x === "string")
      ) {
        throw new Error("device-docker: the egress proxy reported an unreadable list");
      }
      return { mode: "allowlist", allowHosts: hosts };
    },
    killOperation: async (h, uuid, signal) => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) {
        throw new Error("invalid operation control id");
      }
      // never restarts a replacement under the same name (§5.3)
      if (handleFence(h) !== undefined) await checkIncarnation(h, signal);
      await killOrRestart(
        h.id,
        ["/bin/sh", "-c", KILL_OPERATION_SCRIPT, "capybara-killop", uuid],
        signal,
      );
    },
    backgroundLaunchBarrier: test.backgroundLaunchBarrier,
    afterRevokeKill: test.afterRevokeKill,
    backgroundSpoolCapBytes: test.backgroundSpoolCapBytes,
    beforeBackgroundLaunch: test.beforeBackgroundLaunch,
    loseBackgroundAck: test.loseBackgroundAck,
    backgroundStartCommand: test.backgroundStartCommand,
    interceptBackgroundStdin: test.interceptBackgroundStdin,
  };
  const operations = createOperations({
    transport,
    network: { openPublic: !cfg.refuseOpenNetwork },
  });

  // ---------- device services (browser use spec §5-6, src/services.ts) ----------

  const stoppedService = (name: string): DeviceServiceStatus => ({
    name,
    state: "stopped",
    startedAt: null,
    stateDir: serviceStateDir(name),
  });

  /**
   * Runs the service manager in the container as the service user (never the sandbox user agent
   * commands run as). `start` starts a stopped container first (a normal ensure) and makes the
   * workspace downloads directory as the sandbox user; otherwise a stopped container answers
   * `stopped` (its processes died with it) and is left stopped. A container from an image without
   * the service user answers {@link SERVICE_IMAGE_TOO_OLD}.
   */
  const manage = async (
    h: SandboxHandle,
    op: "status" | "ensure" | "stop",
    name: string,
    signal: AbortSignal,
    o: { stdin?: Uint8Array; start?: boolean } = {},
  ): Promise<DeviceServiceStatus | typeof FILES_NEEDED> => {
    signal.throwIfAborted();
    if (o.stdin) test.onServiceManagerStdin?.(name, o.stdin.byteLength);
    const go = async () => {
      if (o.start)
        await run(h.id, {
          cmd: ["/bin/sh", "-c", DOWNLOADS_DIR_SCRIPT, "capybara-downloads", SERVICE_DOWNLOADS_DIR],
          user: SANDBOX_USER,
          cwd: "/",
          maxOutputBytes: STDERR_ROOM,
          timeoutMs: 30_000,
          signal,
          incarnation: h,
        });
      try {
        return await run(h.id, {
          cmd: managerArgv(op, name),
          user: SERVICE_USER,
          cwd: "/",
          ...(o.stdin && { stdin: o.stdin }),
          maxOutputBytes: 64 * 1024,
          timeoutMs: SERVICE_MANAGER_TIMEOUT_MS,
          signal,
          incarnation: h,
        });
      } catch (e) {
        if (noServiceUser(e)) {
          await stopLegacyServices(h, signal);
          throw new Error(SERVICE_IMAGE_TOO_OLD, { cause: e });
        }
        throw e;
      }
    };
    let r: RunResult;
    if (o.start) r = await autoStart(h, signal, go);
    else {
      try {
        r = await go();
      } catch (e) {
        if (e instanceof NotRunningError) return stoppedService(name);
        // no service user in the image: no service can run there
        if (e instanceof Error && e.message === SERVICE_IMAGE_TOO_OLD) return stoppedService(name);
        throw e;
      }
    }
    if (r.aborted) throw abortReason(signal);
    const reply = {
      exitCode: r.exitCode,
      stdout: r.stdout.toString("utf8"),
      stderr: stderrOf(r),
      timedOut: r.timedOut,
    };
    if (r.exitCode !== 0 && noServiceUser(reply.stderr)) throw new Error(SERVICE_IMAGE_TOO_OLD);
    if (op === "ensure" && isFilesNeeded(reply)) return FILES_NEEDED;
    return parseManagerReply(name, reply);
  };

  /**
   * Ends the services an image from before isolated services ran as the sandbox user (their
   * profile is readable by agent commands, and no provider call reaches them any more): every
   * process of that user whose command line names the old state or run root. Best effort.
   */
  const stopLegacyServices = async (h: SandboxHandle, signal: AbortSignal) => {
    await run(h.id, {
      cmd: ["/bin/sh", "-c", LEGACY_SERVICES_KILL, "capybara-legacy-services"],
      user: SANDBOX_USER,
      cwd: "/",
      maxOutputBytes: STDERR_ROOM,
      timeoutMs: 15_000,
      signal,
      incarnation: h,
    }).catch(() => undefined);
  };

  /** `manage` for the calls that never ask for files (status, stop, an `ifRunning` ensure). */
  const manageStatus = async (...a: Parameters<typeof manage>): Promise<DeviceServiceStatus> => {
    const s = await manage(...a);
    if (s === FILES_NEEDED) throw new Error(`device service ${a[2]}: unexpected files request`);
    return s;
  };

  /**
   * Starts the socket relay to the service's socket (an exec as the service user with stdin
   * attached: the socket is that user's alone) and returns a relay stream over the hijacked connection: stdin carries our framed
   * messages, the demultiplexed stdout the service's, stderr the relay's `ready` or its reason.
   * A stopped container is not started: the service died with it.
   */
  const openRelay = async (h: SandboxHandle, name: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const notRunning = (cause: unknown) =>
      new Error(`device service ${name} is not running: the instance is stopped`, { cause });
    if (handleFence(h) !== undefined) await checkIncarnation(h, signal);
    let execId: string;
    try {
      const r = await api.json<{ Id: string }>("POST", `/containers/${enc(h.id)}/exec`, {
        body: {
          AttachStdin: true,
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          // inline: an instance made from an older image runs it as well
          Cmd: relayArgv(name),
          User: SERVICE_USER,
          Env: [`PATH=${SYSTEM_PATH}`],
          WorkingDir: "/",
        },
        signal,
      });
      execId = r.Id;
    } catch (e) {
      if (isStatus(e, 404)) {
        throw new SandboxGoneError(`sandbox container ${h.id} no longer exists`, { cause: e });
      }
      if (isStatus(e, 409)) throw notRunning(e);
      throw e;
    }
    let socket: Duplex;
    try {
      socket = await api.hijack(`/exec/${execId}/start`, { Detach: false, Tty: false }, signal);
    } catch (e) {
      if (isStatus(e, 404)) {
        throw new SandboxGoneError(`sandbox container ${h.id} no longer exists`, { cause: e });
      }
      if (isStatus(e, 409)) throw notRunning(e);
      throw e;
    }
    const opened = relayStream(name, {
      write: (bytes) =>
        new Promise<void>((resolve, reject) => {
          socket.write(bytes, (e) => (e ? reject(e) : resolve()));
        }),
      // the exec's stdin closes with the connection, and the relay then drops its connection
      // to the service and exits
      close: () => socket.destroy(),
      pause: () => socket.pause(),
      resume: () => socket.resume(),
    });
    const demux = new StreamDemuxer((kind, data) =>
      kind === 1 ? opened.sink.stdout(data) : opened.sink.stderr(data),
    );
    socket.on("data", (c: Buffer) => demux.push(c));
    socket.on("error", (e) => opened.sink.ended(`the relay connection failed: ${e.message}`));
    socket.on("end", () => socket.destroy());
    socket.on("close", () => opened.sink.ended());
    return opened;
  };

  /**
   * The device report: what the container is, no home, the cpu / memory / disk the instance was
   * created with (read from the container and its workspace volume; none without an instance),
   * and files can be reset. The revision names the plugin version, the runtime, the instance and
   * its limits, so it changes whenever the rest does.
   */
  const report = async (device: DeviceRef, signal: AbortSignal): Promise<DeviceReport> => {
    signal.throwIfAborted();
    const limits = device.handle === null ? null : await instanceLimits(device.handle, signal);
    const lines = limits === null ? [] : reportLimitLines(limits);
    const revision = [
      cfg.version ?? "unversioned",
      cfg.runtime,
      device.handle?.id ?? "none",
      ...(limits === null ? [] : [limitsRevision(limits)]),
    ].join(":");
    return {
      revision,
      description: {
        en: "A Docker container (runc or gVisor) with its files on a volume; the container is the sandbox.",
        zh: "Docker 容器（runc 或 gVisor），文件保存在卷上；容器本身就是沙箱。",
      },
      home: null,
      limits: lines,
      reset: true,
      changeHint: CHANGE_HINT,
    };
  };

  /** The limits an instance was created with; null when its container is gone. */
  const instanceLimits = async (
    h: SandboxHandle,
    signal: AbortSignal,
  ): Promise<InstanceLimits | null> => {
    let c: { HostConfig?: { NanoCpus?: number; Memory?: number } };
    try {
      c = await api.json("GET", `/containers/${enc(h.id)}/json`, { signal });
    } catch (e) {
      if (isStatus(e, 404)) return null;
      throw e;
    }
    // only a volume driver with a `size` option limits disk (the local driver does not)
    let diskMb: number | null = null;
    if (cfg.volumeDriver !== undefined) {
      try {
        const v = await api.json<{ Options?: Record<string, string> | null }>(
          "GET",
          `/volumes/${enc(sandboxResourceNames(h.id).workspace)}`,
          { signal },
        );
        diskMb = parseSizeMb(v.Options?.size);
      } catch (e) {
        if (!isStatus(e, 404)) throw e;
      }
    }
    const nanoCpus = c.HostConfig?.NanoCpus ?? 0;
    const memory = c.HostConfig?.Memory ?? 0;
    return {
      cpu: nanoCpus > 0 ? nanoCpus / 1e9 : null,
      memoryMb: memory > 0 ? Math.round(memory / MIB) : null,
      diskMb,
    };
  };

  // ---------- 契约 ----------

  return {
    // docker exec instances are independent; auto-start tolerates concurrent starts (304 / 409)
    concurrentExec: true,
    limitsApplyAt: "instance",
    // the egress proxy enforces a host allowlist (an empty one is NetworkMode none)
    networkAllowlist: true,

    report,

    async createFileSystem({ name, limits, signal }) {
      signal.throwIfAborted();
      if (!NAME_RE.test(name)) throw new Error(`invalid sandbox name: ${name}`);
      checkLimits(limits);
      const n = sandboxResourceNames(name);
      // an existing file system of this name is returned as it is (never replaced)
      const made = await ensureVolume(
        {
          Name: n.workspace,
          Labels: baseLabels(name, "workspace"),
          ...(cfg.volumeDriver !== undefined && {
            Driver: cfg.volumeDriver,
            DriverOpts: { size: `${limits.diskMb}M` },
          }),
        },
        signal,
      );
      await ensureVolume({ Name: n.skills, Labels: baseLabels(name, "skills") }, signal);
      // A new workspace is a new file system: a service volume left from a lost one of the same
      // name (its workspace removed behind the plugin's back) holds stale state and goes first.
      if (made) await removeWithRetry(`/volumes/${enc(n.svc)}`, signal);
      await ensureVolume(svcVolume(name, limits), signal);
      return { id: name };
    },

    async destroyFileSystem(fs, signal) {
      await destroyFileSystemByName(fs.id, signal);
    },

    destroyFileSystemByName,

    async create({ name, image, limits, fileSystem, signal, fence }) {
      signal.throwIfAborted();
      if (!NAME_RE.test(name)) throw new Error(`invalid sandbox name: ${name}`);
      if (!NAME_RE.test(fileSystem.id)) {
        throw new Error(`invalid file system id: ${fileSystem.id}`);
      }
      checkLimits(limits);
      const sandboxImage = image ?? cfg.defaultImage;
      if (sandboxImage === undefined) {
        throw new Error("device-docker: create got no image and the provider has no default image");
      }
      // refuses the open public network under refuseOpenNetwork before Docker is touched
      const plan = planInstance(limits, cfg.refuseOpenNetwork);
      const n = sandboxResourceNames(name);
      const v = sandboxResourceNames(fileSystem.id);
      // Docker would create a missing mount source as a new, empty volume: check first
      const gone = () =>
        new FileSystemGoneError(
          `sandbox file system ${fileSystem.id} is gone (volume ${v.workspace} or ${v.skills} missing)`,
        );
      if (!(await checkFileSystem(fileSystem.id, signal)).ok) throw gone();
      // the service state volume belongs to the file system as well; one made before device
      // services has none yet: made here (empty, like a device that never ran a service)
      await ensureVolume(svcVolume(fileSystem.id, limits), signal);
      // An old instance of the same name (the kernel exited before recording the handle...):
      // replace the instance; the file system stays. Unless it carries a higher fence token than
      // this call: then a newer holder made or updated it, and this create is stale (§5.2; a check
      // then act, Docker has no conditional remove, so the handle's identity check closes the
      // rest, §5.3). Without a token (an older kernel) the new instance is seeded with 0.
      const token = tokenOf(fence);
      await refuseStale(name, "create", token, signal, true);
      await removeInstance(name, signal);
      // the pre-isolation service state (the sandbox user's: the agent could read it) goes now;
      // best effort, the file system's destroy removes it too
      await api.json("DELETE", `/volumes/${enc(v.legacySvc)}`, { signal }).catch(() => undefined);
      try {
        let networkMode = "none";
        // the egress control, when the proxy image has it (an older own build of a deployment
        // does not: its instances take the proxy swap and recreate paths)
        let control = !test.legacyEgress;
        if (plan.mode !== "none") {
          // The sandbox joins only its internal network, which has no exit; its egress proxy is the
          // only other member and joins the shared network for the outbound leg.
          await ensureSharedNetwork(signal);
          await ensureInternalNetwork(name, signal);
          control &&= await egressImageHasControl(signal);
          if (control) {
            // the proxy's config volume (removeInstance above removed any earlier one)
            await ensureVolume(
              { Name: n.egressConf, Labels: baseLabels(name, "egress-conf") },
              signal,
            );
          }
          if (
            !(await createEgress(
              name,
              plan.mode,
              plan.allowHosts,
              signal,
              false,
              control,
              token ?? 0,
            ))
          ) {
            throw new Error(`device-docker: the egress config volume ${n.egressConf} went away`);
          }
          networkMode = n.network;
        }

        const memory = limits.memoryMb * MIB;
        // /tmp is tmpfs (it counts against the memory quota): half the memory, at most diskMb.
        const tmpMb = Math.max(16, Math.min(limits.diskMb, Math.floor(limits.memoryMb / 2)));
        await createContainer(
          n.container,
          {
            Image: sandboxImage,
            User: INIT_USER,
            WorkingDir: "/workspace",
            Cmd: ["sleep", "infinity"],
            Env: sandboxEnv(name, plan.mode),
            Labels: {
              ...baseLabels(name, "sandbox"),
              ...planLabels(plan, control),
              [LABEL_SERVICES]: SERVICES_VERSION,
              [LABEL_FENCE]: String(token ?? 0),
            },
            HostConfig: {
              Runtime: cfg.runtime,
              Init: true,
              NanoCpus: Math.round(limits.cpu * 1e9),
              Memory: memory,
              MemorySwap: memory,
              PidsLimit: PIDS_LIMIT,
              ReadonlyRootfs: true,
              CapDrop: ["ALL"],
              SecurityOpt: ["no-new-privileges:true"],
              IpcMode: "private",
              NetworkMode: networkMode,
              // One profile for every instance: room for browsers and other shared-memory users.
              ShmSize: plan.shmBytes,
              Tmpfs: {
                "/tmp": `rw,nosuid,nodev,size=${tmpMb}m,mode=1777`,
                // the services' sockets, records and temporary files: the service user's, private,
                // made before any agent command could plant a directory there
                [SERVICE_RUN_ROOT]: `rw,nosuid,nodev,size=${Math.min(64, tmpMb)}m,uid=${SERVICE_UID},gid=${SERVICE_UID},mode=0700`,
              },
              Mounts: [
                { Type: "volume", Source: v.workspace, Target: "/workspace" },
                { Type: "volume", Source: v.skills, Target: "/skills", ReadOnly: true },
                // Writable mount of the same volume: only root can enter it (/opt/capybara is
                // 0700), and the plugin writes skills through it.
                { Type: "volume", Source: v.skills, Target: "/opt/capybara/skills" },
                // Device service state, outside the workspace (no project, share or Glob reaches
                // it); the image's directory there is the service user's, 0700, and Docker copies
                // its owner onto the empty volume at the first mount.
                { Type: "volume", Source: v.svc, Target: SERVICE_STATE_ROOT },
              ],
            },
          },
          signal,
        );
        // The volumes may have been removed between the check and the container create, in which
        // case Docker made empty, unlabelled ones for the mounts: drop the container that uses
        // them, remove those empty volumes (so a later createFileSystem of this name makes real
        // ones) and refuse
        const after = await checkFileSystem(fileSystem.id, signal);
        if (!after.ok) {
          await removeInstance(name, signal);
          await Promise.all(
            after.unlabelled.map((u) => removeWithRetry(`/volumes/${enc(u)}`, signal)),
          );
          throw gone();
        }
        await start(n.container, signal);
        await initRecords(n.container);
      } catch (e) {
        // No cleanup when aborted: a new lock holder may already use the same name; leftovers go
        // with the next create or destroyByName. The cleanup drops the instance only.
        if (!signal.aborted) {
          await removeInstance(name, AbortSignal.timeout(60_000)).catch(() => undefined);
        }
        throw e;
      }
      // the handle names this incarnation (§5.3): every later call checks the container's label
      return { id: name, fence: token ?? 0 } as SandboxHandle;
    },

    resume,

    // Called under the kernel's exclusive lease when the device's network changed
    async update(h, limits, signal, fence) {
      signal.throwIfAborted();
      checkLimits(limits);
      const plan = planInstance(limits, cfg.refuseOpenNetwork);
      let c: {
        State: { Running: boolean; Paused?: boolean };
        Config: { Labels: Record<string, string> | null };
      };
      try {
        c = await api.json("GET", `/containers/${enc(h.id)}/json`, { signal });
      } catch (e) {
        if (isStatus(e, 404)) return "recreate";
        throw e;
      }
      const labels = c.Config.Labels ?? {};
      if (!sameIncarnation(h, labels)) {
        throw new SandboxGoneError(`sandbox container ${h.id} was replaced`);
      }
      // No network cannot be applied to a running proxy container in place (updateDecision agrees
      // for a `none` plan and for every container without this contract's labels).
      const decision = updateDecision(labels, plan);
      if (decision === "recreate") return "recreate";
      const n = sandboxResourceNames(h.id);
      if (decision === "apply") {
        // without a token (an older kernel) freshness cannot be proven: recreate (§4.4)
        const token = tokenOf(fence);
        if (token === undefined) return "recreate";
        return applyInPlace(h, c, labels, plan, signal, token);
      }
      // Replace the egress proxy with the new mode and hosts; the container, its environment
      // and its internal network stay. Open connections through the old proxy end.
      const control = hadControl(labels);
      await api
        .json("DELETE", `/containers/${enc(n.egress)}`, { query: { force: true }, signal })
        .catch(ignore(404));
      await ensureSharedNetwork(signal);
      if (!(await ensureInternalNetwork(h.id, signal))) return "recreate";
      try {
        if (
          !(await createEgress(
            h.id,
            proxyModeOf(plan),
            plan.allowHosts,
            signal,
            false,
            control,
            // the caller's token too, so the stored token never falls behind an answered call
            Math.max(labelFence(labels) ?? 0, tokenOf(fence) ?? 0),
          ))
        ) {
          return "recreate";
        }
      } catch (e) {
        // A proxy that was made but never became ready (or the call was aborted) may allow more
        // than the labels record, and resume would just start it again: drop it, so the next
        // resume rebuilds the proxy from the labels (the lower bound). The kernel treats a
        // failed update as a recreate.
        await api
          .json("DELETE", `/containers/${enc(n.egress)}`, {
            query: { force: true },
            signal: AbortSignal.timeout(60_000),
          })
          .catch(() => undefined);
        throw e;
      }
      // a suspended instance keeps its proxy stopped too
      if (!c.State.Running) {
        await api
          .json("POST", `/containers/${enc(n.egress)}/stop`, { query: { t: STOP_SECONDS }, signal })
          .catch(ignore(304, 404));
      }
      return "updated";
    },

    async suspend(h, signal) {
      signal.throwIfAborted();
      const n = sandboxResourceNames(h.id);
      for (const c of [n.container, n.egress]) {
        await api
          .json("POST", `/containers/${enc(c)}/stop`, { query: { t: STOP_SECONDS }, signal })
          .catch(ignore(304, 404));
      }
    },

    // a stale holder never removes an instance a newer holder created (its create label, §5.2)
    async destroy(h, signal, fence) {
      await refuseStale(h.id, "destroy", tokenOf(fence), signal, true);
      await removeInstance(h.id, signal);
    },

    async destroyByName(name, signal, fence) {
      await refuseStale(name, "destroyByName", tokenOf(fence), signal, true);
      await removeInstance(name, signal);
    },

    async killAll(h, signal) {
      signal.throwIfAborted();
      // 先确认容器在跑（停了就启动；不在抛 SandboxGoneError），再杀；杀进程的 exec 起不来时重启容器
      await autoStart(h, signal, () =>
        run(h.id, {
          cmd: ["true"],
          user: SANDBOX_USER,
          maxOutputBytes: 1024,
          signal,
          incarnation: h,
        }),
      );
      await killOrRestart(h.id, ["/bin/sh", "-c", KILL_ALL_SCRIPT, "capybara-killall"], signal);
    },

    async killTagged(h, tags, signal) {
      signal.throwIfAborted();
      for (const t of tags) {
        if (!SANDBOX_TAG_RE.test(t)) throw new Error("invalid sandbox tag");
      }
      if (tags.length === 0) return;
      // like killAll: the container must run first (started when stopped, SandboxGoneError when
      // missing); when the kill exec cannot start, the container restarts (siblings end too)
      await autoStart(h, signal, () =>
        run(h.id, {
          cmd: ["true"],
          user: SANDBOX_USER,
          maxOutputBytes: 1024,
          signal,
          incarnation: h,
        }),
      );
      await killOrRestart(
        h.id,
        ["/bin/sh", "-c", KILL_TAGGED_SCRIPT, "capybara-killtagged", ...tags],
        signal,
      );
    },

    // `args.actor` is informational in phase 1: not used for anything
    async exec(h, args): Promise<ExecResult> {
      args.signal.throwIfAborted();
      return execWith(h, args, execControlPath(args.tag));
    },

    async readFile(h, path, opts) {
      opts.signal.throwIfAborted();
      checkPath(path);
      const want = opts.maxBytes + 1;
      const r = await fileOp(
        h,
        {
          cmd: ["/bin/sh", "-c", READ_SCRIPT, "capybara-read", path, String(want)],
          user: SANDBOX_USER,
          maxOutputBytes: want + STDERR_ROOM,
        },
        opts.signal,
      );
      if (r.exitCode === 3 || r.exitCode === 4) return null;
      if (r.exitCode !== 0) throw new Error(`cannot read ${path}: ${stderrOf(r)}`);
      const truncated = r.stdout.byteLength > opts.maxBytes;
      const data = truncated ? r.stdout.subarray(0, opts.maxBytes) : r.stdout;
      return { data: new Uint8Array(data), truncated };
    },

    async writeFile(h, path, data, signal) {
      signal.throwIfAborted();
      checkPath(path);
      const skills = path === "/skills" || path.startsWith("/skills/");
      const r = await fileOp(
        h,
        {
          cmd: [
            "/bin/sh",
            "-c",
            WRITE_SCRIPT,
            "capybara-write",
            skills ? `/opt/capybara${path}` : path,
            String(data.byteLength),
          ],
          user: skills ? ROOT_USER : SANDBOX_USER,
          stdin: data,
          maxOutputBytes: STDERR_ROOM,
        },
        signal,
      );
      if (r.exitCode !== 0) throw new Error(`cannot write ${path}: ${stderrOf(r)}`);
    },

    async stat(h, path, signal) {
      signal.throwIfAborted();
      checkPath(path);
      const r = await fileOp(
        h,
        {
          cmd: ["/bin/sh", "-c", STAT_SCRIPT, "capybara-stat", path],
          user: SANDBOX_USER,
          maxOutputBytes: STDERR_ROOM,
        },
        signal,
      );
      if (r.exitCode === 3) return null;
      const m = r.stdout.toString("utf8").match(/^(\d+) (.+)\n?$/);
      if (r.exitCode !== 0 || !m) throw new Error(`cannot stat ${path}: ${stderrOf(r)}`);
      return { size: Number(m[1]), isDir: m[2] === "directory" };
    },

    // the container's workspace is the whole area a cloud device offers (core spec 2026-11-14
    // §4.2): the instance is the sandbox, and the kernel scopes a cloud device's projects to it
    async list(h, path, opts) {
      opts.signal.throwIfAborted();
      const p = checkListPath(path);
      const r = await listOp(h, "list", p, listLimit(opts.limit), opts.signal);
      return finishList(p, r, NO_PYTHON);
    },

    async scan(h, base, opts) {
      opts.signal.throwIfAborted();
      const b = checkListPath(base);
      const r = await listOp(h, "scan", b, 0, opts.signal);
      return finishScan(b, r, NO_PYTHON);
    },

    /**
     * A device service: a process the manager starts detached in its own session as the service
     * user (`capybara-svc`, never the sandbox user: agent commands can neither read its state nor
     * reach its socket or process), keyed by its id, its state directory on the device's service
     * state volume (`<name>-services`). Its network is the instance's: the
     * manager hands it the container's egress proxy variables (`HTTPS_PROXY` / `HTTP_PROXY`, so a
     * browser's `--proxy-server` reaches the proxy), and the egress proxy enforces the device's
     * allowlist live (an in-place apply swaps the list and closes every connection the new list
     * does not cover; a change of kind recreates the container, and the service with it). So an
     * `ifRunning` ensure after an allowlist change has nothing to re-apply.
     */
    async ensureService(h, spec, signal, opts) {
      if (opts?.ifRunning === true) {
        return manageStatus(h, "ensure", spec.name, signal, {
          stdin: managerRequest(spec, { ifRunning: true }),
        });
      }
      // digest first (R27): the files cross only when the state directory does not hold them
      const first = await manage(h, "ensure", spec.name, signal, {
        stdin: managerRequest(spec),
        start: true,
      });
      if (first !== FILES_NEEDED) return first;
      return manageStatus(h, "ensure", spec.name, signal, {
        stdin: managerRequest(spec, { withFiles: true }),
        start: true,
      });
    },

    async stopService(h, name, signal) {
      await manageStatus(h, "stop", name, signal);
    },

    async serviceStatus(h, name, signal) {
      return manageStatus(h, "status", name, signal);
    },

    async serviceRequest(h, name, body, opts) {
      opts.signal.throwIfAborted();
      const limit = AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)]);
      let opened: Awaited<ReturnType<typeof openRelay>>;
      try {
        opened = await openRelay(h, name, limit);
      } catch (e) {
        opts.signal.throwIfAborted();
        if (limit.aborted) {
          throw new Error(
            `device service ${name} did not answer within ${String(opts.timeoutMs)} ms`,
          );
        }
        throw e;
      }
      return relayRequest(name, opened, body, opts);
    },

    async openStream(h, target, signal) {
      const opened = await openRelay(h, target.service, signal);
      const onAbort = () => opened.stream.close("aborted while opening");
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await opened.ready;
        signal.throwIfAborted();
        await opened.stream.send(new TextEncoder().encode(JSON.stringify({ kind: "stream" })));
      } catch (e) {
        opened.stream.close("open failed");
        signal.throwIfAborted();
        throw e;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      return opened.stream;
    },

    // The operation contract (operations.ts): fresh immutable scopes per invocation.
    permissionSupport: operations.permissionSupport,
    operation: operations.operation,
    prepare: operations.prepare,
    browse: operations.browse,
    revokeOperation: operations.revokeOperation,
    background: operations.background,
  };
}

/** Kills the sandbox user's pre-isolation services and relays (`pkill`, procps). */
const LEGACY_SERVICES_KILL =
  "pkill -9 -u 1000 -f '[/]var/lib/capybara/svc/|[/]tmp/[.]capybara-svc/' >/dev/null 2>&1; exit 0";

/**
 * Docker could not run an exec as the service user: the container's image predates it (Docker
 * names the user it did not find, on the exec's start or in its output).
 */
function noServiceUser(e: unknown): boolean {
  const text = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  return (
    /unable to find user|no matching entries in passwd/i.test(text) && text.includes(SERVICE_USER)
  );
}

const NO_PYTHON =
  "device-docker: the sandbox image has no python3 or no timeout (looked up in /usr/local/bin, /usr/bin, /bin), which list and scan need; use the published image or add them to your own";

/**
 * 解码命令输出。被截断时先退回到完整的 UTF-8 字符边界（截断点落在多字节字符中间时丢掉残缺的尾巴），
 * 不在末尾留下替换字符。
 */
export function decodeOutput(buf: Buffer, truncated: boolean): string {
  let end = buf.byteLength;
  if (truncated) {
    // 从末尾往回找最后一个非续字节（10xxxxxx 之外），看它要求的长度是否完整
    for (let i = end - 1; i >= 0 && i >= end - 4; i--) {
      const b = buf[i] as number;
      if ((b & 0xc0) === 0x80) continue;
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
      if (end - i < need) end = i;
      break;
    }
  }
  return buf.subarray(0, end).toString("utf8");
}

function checkLimits(l: SandboxLimits): void {
  if (!(l.cpu > 0) || !(l.memoryMb > 0) || !(l.diskMb > 0)) {
    throw new Error("sandbox limits cpu, memoryMb and diskMb must be positive");
  }
  for (const host of networkOf(l).hosts) {
    const errors = validateAllowHost(host);
    if (errors.length > 0)
      throw new Error(`invalid network.hosts entry ${host}: ${errors.join("; ")}`);
  }
}

/** The limits an instance was created with, as far as Docker records them (null = not limited). */
export interface InstanceLimits {
  cpu: number | null;
  memoryMb: number | null;
  diskMb: number | null;
}

/** A volume `size` option (`2048M`, `2G`, `512m`) in MiB; null when absent or unreadable (pure). */
export function parseSizeMb(size: string | undefined): number | null {
  const m = /^(\d+(?:\.\d+)?)([kKmMgGtT]?)[bB]?$/.exec(size?.trim() ?? "");
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? "").toLowerCase();
  const mb =
    unit === "t"
      ? n * 1024 * 1024
      : unit === "g"
        ? n * 1024
        : unit === "m"
          ? n
          : unit === "k"
            ? n / 1024
            : n / MIB;
  return mb > 0 ? Math.round(mb) : null;
}

/** Who changes a Docker device's limits and where (`DeviceReport.changeHint`). */
export const CHANGE_HINT = {
  en: "CPU, memory and disk come from the platform's sandbox limits (a super admin's deployment settings); the network is this device's network setting, within the organization's and the platform's limits. The container is the whole sandbox: nothing runs outside it.",
  zh: "CPU、内存和磁盘来自平台的沙箱限制（超级管理员的部署设置）；网络是这台设备的网络设置，在组织和平台的限制之内。容器就是整个沙箱，没有命令在它之外运行。",
} as const;

/** The report's limit lines for an instance's limits (pure). */
export function reportLimitLines(l: InstanceLimits): DeviceReportLimit[] {
  const out: DeviceReportLimit[] = [];
  if (l.cpu !== null) {
    out.push({ label: { en: "CPU", zh: "CPU" }, value: { en: `${Number(l.cpu.toFixed(2))}` } });
  }
  if (l.memoryMb !== null) {
    out.push({ label: { en: "Memory", zh: "内存" }, value: { en: `${l.memoryMb} MB` } });
  }
  if (l.diskMb !== null) {
    out.push({ label: { en: "Disk", zh: "磁盘" }, value: { en: `${l.diskMb} MB` } });
  }
  return out;
}

/** The limits' part of the report revision (pure). */
export function limitsRevision(l: InstanceLimits): string {
  return [l.cpu, l.memoryMb, l.diskMb].map((v) => (v === null ? "-" : String(v))).join("-");
}
