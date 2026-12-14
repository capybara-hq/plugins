import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import {
  CLOCK_SKEW_MS,
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  DEVICE_BACKGROUND_TAIL_MIN_BYTES,
  type DeviceFence,
  type DeviceProvider,
  type DeviceRef,
  type DeviceReport,
  type DeviceReportLimit,
  type DeviceServiceStatus,
  deviceExecTagTime,
  type ExecRequest,
  type ExecResult,
  FileSystemGoneError,
  type Logger,
  type OperationRules,
  parseExecRequest,
  SANDBOX_TAG_RE,
  SandboxGoneError,
  type SandboxHandle,
  type SandboxLimits,
  SandboxScopeDeniedError,
  StaleFenceError,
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
import {
  BACKGROUND_DIR,
  BACKGROUND_SCRIPT,
  execStatus,
  networkReport,
  parseStatusAnswer,
  parseTailAnswer,
} from "./operations.js";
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

/** The SDK's provider with the optional project and service methods present. */
export type DockerSandboxProvider = DeviceProvider &
  Required<
    Pick<
      DeviceProvider,
      | "list"
      | "scan"
      | "ensureService"
      | "stopService"
      | "serviceStatus"
      | "serviceRequest"
      | "openStream"
    >
  >;

/**
 * The egress proxy's public network: `open-public` reaches any public host on any port, `allowlist`
 * only the given hosts (none at all for an empty list). Private, loopback, link-local and metadata
 * addresses are refused by resolved IP in both; a private address is admitted only for a host a
 * call's rules list, metadata and loopback never.
 */
export type ProxyMode = "open-public" | "allowlist";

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
   * Refuse rules whose public network is `"open"` (default `false`): for locked-down deployments.
   * Every `create`, `resume`, `ensureService` and work call carrying such rules fails with an error
   * that names this setting, so an operator can find it.
   */
  refuseOpenNetwork?: boolean | undefined;
  /**
   * The deployment's own ranges (IPv4 / IPv6 CIDRs) every egress proxy refuses on top of its
   * built-in list, whatever a call's private hosts list (`DENIED_CIDRS`).
   */
  deniedCidrs?: string[] | undefined;
}

/**
 * **Test only** options: only code that calls {@link createDockerSandbox} directly can pass them;
 * the plugin's deployment config cannot (index.ts's deployment schema is strict, extra keys throw).
 */
export interface DockerSandboxTestOptions {
  beforeReservation?: () => Promise<void>;
  afterReservation?: () => Promise<void>;
  beforeRecoveryReservation?: () => Promise<void>;
  beforeStop?: () => Promise<void>;
  beforeApply?: () => Promise<void>;
  beforeLaunch?: () => Promise<void>;
  beforeVerify?: () => Promise<void>;
  beforeReport?: () => Promise<void>;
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
/**
 * The generation of an instance's contract: `3` = device-provider@2 (the rules of every call are
 * applied to the egress proxy, no network in the labels, tag records on the proxy's volume). An
 * instance without it (made before) answers `gone` on resume, so the kernel recreates it on the
 * same files and the current image; its old services end with it.
 */
const LABEL_SERVICES = "dev.capybara.sandbox.services";
const SERVICES_VERSION = "3";
/**
 * On the sandbox container and its egress proxy: the fence token the instance was created with
 * (device update fencing design §5.2). A lower bound of the token the instance holds (its proxy
 * raises its own with each in-place apply), and the identity a handle names (§5.3).
 */
const LABEL_FENCE = "dev.capybara.sandbox.fence";
/** The egress proxy's config volume (its tag records) and control socket (on a tmpfs). */
const EGRESS_CONFIG_DIR = "/config";
const EGRESS_CONTROL_DIR = "/run/egress";
const EGRESS_EXIT_DIR = "/bg";
/** The egress proxy image's user (`node`, uid 1000): it owns the config volume and control socket. */
const EGRESS_USER = "node";
/** How long one control call may take (the proxy's own deadline is 30 s too). */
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
     * The background commands' spools and exit records (src/operations.ts), mounted at
     * `BACKGROUND_DIR`: owned by the sandbox user (Docker copies the image directory's owner onto
     * the empty volume at its first mount) and kept with the file system, so a tag's record lives
     * across suspend and resume.
     */
    bg: `${name}-bg`,
    /**
     * The state volume of the services before they ran as their own user (owned by the sandbox
     * user, so unusable now): removed at the next create and with the file system.
     */
    legacySvc: `${name}-svc`,
  };
}

/** The `/dev/shm` size every instance gets: `min(1 GiB, memoryMb / 4)`, one profile for all. */
export function shmBytes(limits: SandboxLimits): number {
  return Math.min(GIB, Math.max(1, Math.floor(limits.memoryMb / 4)) * MIB);
}

/**
 * The sandbox container's environment: `HTTP(S)_PROXY` and `ALL_PROXY` / `GRPC_PROXY` through the
 * proxy's CONNECT port and `GIT_SSH_COMMAND` through its SOCKS5 port, so HTTP clients, ssh, gRPC
 * and SOCKS- or CONNECT-aware clients reach the network. Loopback bypasses the proxy
 * (`NO_PROXY`): the instance's own loopback is open.
 */
export function sandboxEnv(name: string): string[] {
  const env = ["HOME=/workspace", "LANG=C.UTF-8"];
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
 * `capybara:<tag>` that make the egress proxy hold the command to its own private hosts and report
 * what it was refused and reached (egress-proxy/proxy.mjs `operationTag`; the proxy authenticates
 * nobody). `GIT_SSH_COMMAND` (SOCKS, which carries no tag) stays the instance's: ssh reaches the
 * instance's private hosts (those of the latest device service rules) and the public network only.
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
 * The egress proxy container's environment (egress-proxy/proxy.mjs): the proxy starts closed (an
 * empty allowlist, no private host) and the provider applies the rules of the first call, plus the
 * deployment's denied ranges.
 */
export function egressProxyEnv(
  testHosts?: Record<string, string>,
  deniedCidrs: readonly string[] = [],
  testResolve?: Record<string, string>,
  fence = 0,
): string[] {
  const env = [
    "MODE=allowlist",
    "ALLOW_HOSTS=[]",
    `PORT=${PROXY_PORT}`,
    `SOCKS_PORT=${SOCKS_PORT}`,
    `FENCE=${fence}`,
  ];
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

function requireFence(fence: DeviceFence | undefined): number {
  const token = tokenOf(fence);
  if (token === undefined) throw new Error("device-docker requires a valid network fence.");
  return token;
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

/** Also used by tests to simulate a detached foreground exec after a kernel crash. */
export function execArgv(
  tag: string,
  command: string,
  timeoutMs: number,
  orphan = false,
): string[] {
  if (!SANDBOX_TAG_RE.test(tag)) throw new Error("Invalid sandbox tag.");
  const seconds = Math.ceil(timeoutMs / 1000) + IN_SANDBOX_GRACE_SECONDS;
  return [
    "/usr/bin/python3",
    "-I",
    "-c",
    BACKGROUND_SCRIPT,
    "exec",
    JSON.stringify({ tag, command, seconds, orphan }),
  ];
}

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
 * The path checks of a file call (absolute, no `..` or empty segments, no control characters) and
 * its write roots: `"instance"` (the device has no owner: the whole instance is writable, the
 * container being the boundary) or the directories the rules name.
 */
function checkPath(p: string): void {
  const errors = validateSandboxPathShape(p);
  if (errors.length > 0)
    throw new Error(`invalid sandbox path ${JSON.stringify(p)}: ${errors.join("; ")}`);
}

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

/** Builds the Docker provider. Unverified stops remain retryable. */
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
   * Drops the instance under `name`: container, egress proxy and internal network. Command history
   * belongs to the device, including stop markers for commands that never started.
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
    await removeWithRetry(`/networks/${enc(n.network)}`, signal);
  };

  /**
   * Remove the instance and proxy first. Docker refuses to remove a volume still mounted
   * by a container, even a stopped one.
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
      removeWithRetry(`/volumes/${enc(n.bg)}`, signal),
      removeWithRetry(`/volumes/${enc(n.egressConf)}`, signal),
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
   * Creates and starts the egress proxy (on the shared network and the sandbox's internal one),
   * mounting the instance's config volume at /config (its records of the commands that ran) and a
   * tmpfs for its control socket. The proxy starts closed: nothing public, no private host, until
   * {@link applyRules} gives it the rules of a call. `false` when the config volume went away
   * (the instance must be made again).
   */
  const createEgress = async (
    name: string,
    signal: AbortSignal,
    mayExist = false,
    fence = 0,
  ): Promise<boolean> => {
    const n = sandboxResourceNames(name);
    const made = createContainer(
      n.egress,
      {
        Image: cfg.egressProxyImage,
        Env: egressProxyEnv(test.egressTestHosts, egressDenied(), test.egressTestResolve, fence),
        Labels: {
          ...baseLabels(name, "egress"),
          [LABEL_FENCE]: String(fence),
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
          // uid 1000 = the image's node user; only processes in this container reach the socket
          Tmpfs: {
            [EGRESS_CONTROL_DIR]: "rw,noexec,nosuid,nodev,size=64k,uid=1000,gid=1000,mode=0700",
          },
          Mounts: [
            { Type: "volume", Source: n.egressConf, Target: EGRESS_CONFIG_DIR },
            // the device's background records, read only: exit codes stay readable while the
            // sandbox is stopped
            { Type: "volume", Source: n.bg, Target: EGRESS_EXIT_DIR, ReadOnly: true },
          ],
        },
        NetworkingConfig: { EndpointsConfig: { [cfg.network]: {}, [n.network]: {} } },
      },
      signal,
    );
    await (mayExist ? made.catch(ignore(409)) : made);
    // The volume may have gone between the caller's check and the create, in which case Docker
    // made an empty, unlabelled one for the mount and the records of the commands that ran are
    // lost: drop that container and volume before anything starts.
    if (!(await egressConfOk(name, signal))) {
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
   * The configured egress proxy image as the daemon has it now (its id): the image is pulled when
   * missing; a failure throws.
   */
  const configuredEgressImage = async (
    signal: AbortSignal,
  ): Promise<{ id: string | undefined }> => {
    // the socket proxy allows the image reference in the path as is (slashes included)
    const path = `/images/${cfg.egressProxyImage}/json`;
    type Img = { Id?: string };
    const inspectImage = () => api.json<Img>("GET", path, { signal });
    let img: Img;
    try {
      img = await inspectImage();
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
      await pull(cfg.egressProxyImage, signal);
      img = await inspectImage();
    }
    return { id: typeof img.Id === "string" && img.Id !== "" ? img.Id : undefined };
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
   * recreate of the instance can give it a network (an internal network of an earlier version, or
   * the config volume gone, which held the records of the commands that ran). A lost or stale
   * proxy is made again on the same volume and networks; it starts closed, so the caller applies
   * the rules of its call afterwards.
   */
  const ensureEgressRunning = async (
    name: string,
    signal: AbortSignal,
    /** The instance's create-time token, for a proxy made again (§5.2). */
    fence = 0,
  ): Promise<boolean | "replaced"> => {
    const n = sandboxResourceNames(name);
    await ensureSharedNetwork(signal);
    // an internal network of an earlier version keeps a host gateway: only a recreate replaces it
    if (!(await ensureInternalNetwork(name, signal))) return false;
    const remake = async (): Promise<boolean> => {
      if (!(await egressConfOk(name, signal))) return false;
      // a concurrent auto-start may create it at the same moment: a name conflict is fine
      try {
        return await createEgress(name, signal, true, fence);
      } catch (e) {
        if (!signal.aborted && !(await egressRunning(name, signal))) return false;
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
    // A lost proxy invalidates outstanding tickets. Only a deliberate upgrade may
    // use the first slot of its replacement.
    if (c === null) return remake();
    // A proxy on another image than the configured one (an older build, or an earlier build under
    // the same tag) is replaced: only the proxy container, on the same config volume and networks.
    // The configured image is resolved (pulled when missing) before anything is removed, so a
    // failure there leaves the running proxy as it is.
    const configured = await configuredEgressImage(signal);
    if (proxyStale(c, configured)) {
      // a concurrent use may have replaced it already: never remove a proxy on the current image
      const again = await inspectProxy();
      if (again !== null && proxyStale(again, configured)) {
        await api
          .json("DELETE", `/containers/${enc(n.egress)}`, { query: { force: true }, signal })
          .catch(ignore(404));
        return (await remake()) ? "replaced" : false;
      }
      return remake();
    }
    if (c.State.Paused) await unpause(n.egress, signal);
    if (!c.State.Running) {
      try {
        await start(n.egress, signal);
        await waitEgressReady(n.egress, signal);
      } catch (e) {
        // a proxy that cannot start stops rather than serve: only a recreate gives the instance
        // a network again
        if (!signal.aborted && !(await egressRunning(name, signal))) return false;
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
  const checkIncarnation = async (h: SandboxHandle, signal: AbortSignal) => {
    let state: { Running: boolean; Paused?: boolean };
    let labels: Record<string, string> | null;
    try {
      const c = await api.json<{
        State: typeof state;
        Config: { Labels: Record<string, string> | null };
      }>("GET", `/containers/${enc(h.id)}/json`, { signal });
      labels = c.Config.Labels;
      state = c.State;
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
    return { State: state };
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
    if (proxy && best !== null) {
      // A suspended or missing proxy may hide a newer generation than either label.
      // Recover just the closed proxy before a destructive lifecycle call.
      if (
        !(await egressRunning(name, signal)) &&
        !(await ensureEgressRunning(name, signal, best))
      ) {
        throw new Error("Cannot verify the persisted network fence.");
      }
      const { fence } = await egressControl(name, "status", undefined, signal);
      if (typeof fence !== "number" || !Number.isSafeInteger(fence) || fence < 0)
        throw new Error("Invalid proxy fence.");
      best = Math.max(best, fence);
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
      await o.kill?.();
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
      if (o.kill) killing = o.kill().finally(cut);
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
      // Stop verification may outlast the command deadline.
      timer?.cancel();
      aborted = true;
      stop();
    };
    o.signal.addEventListener("abort", onAbort, { once: true });
    if (o.signal.aborted) onAbort();

    if (o.stdin !== undefined && o.stdin.byteLength > 0) socket.write(o.stdin);

    const streamError = await ended;
    // Wait for the targeted cancellation before returning.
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
          await o.kill();
          return { ...result, timedOut: true, exitCode: null };
        }
        await sleep(50, o.signal);
      }
    } catch (e) {
      // 输出都收齐了才被中止：按「执行中被中止」返回（进程若还在就杀掉）
      if (o.signal.aborted) {
        await o.kill?.();
        return { ...result, aborted: true, exitCode: null };
      }
      throw e;
    }
  }

  /** 文件操作：以沙箱用户（写 /skills 时以 root 经可写挂载）跑一个小脚本。 */
  const fileOp = async (
    h: SandboxHandle,
    o: Omit<RunOpts, "signal" | "kill">,
    signal: AbortSignal,
    rules?: OperationRules,
  ): Promise<RunResult> => {
    if (rules) await prepare(h, rules, signal, undefined, true);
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
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof NotRunningError)) throw e;
      if ((await recover(h, signal)) === "gone") {
        throw new SandboxGoneError(`sandbox container ${h.id} no longer exists`, { cause: e });
      }
      return await fn();
    }
  }

  /**
   * Runs the egress proxy's control client (`node /app/proxy.mjs control <op>`, as the image's
   * user, through the Docker exec API; the sandbox cannot reach the control socket) and returns its
   * parsed reply. A non-zero exit, a timeout, an abort or an unreadable reply throws.
   */
  const egressControl = async (
    name: string,
    op: "reserve" | "apply" | "status" | "report" | "stop",
    input: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const r = await run(sandboxResourceNames(name).egress, {
      cmd: ["node", "/app/proxy.mjs", "control", op],
      user: EGRESS_USER,
      // the egress proxy's own image (nothing in the sandbox writes there)
      imagePath: true,
      // apply: `{ token, ticket, config, privateHosts, tag }`, report: `{ tag }` as one JSON line on stdin
      ...(op !== "status" && { stdin: Buffer.from(`${JSON.stringify(input)}\n`) }),
      maxOutputBytes: 128 * 1024,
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
    if (r.timedOut || r.exitCode !== 0 || reply === null || reply.ok !== true) {
      if (typeof reply?.current === "number") {
        throw new StaleFenceError("device-docker: stale network fence", { current: reply.current });
      }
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
   * Refuses rules the provider cannot or must not apply, before anything runs: a public network
   * `"open"` under `refuseOpenNetwork` (the error names the setting), and write roots other than
   * `"instance"` for writes (a container confines no directory inside itself: the device has no
   * owner, so the kernel sends `"instance"`).
   */
  const checkRules = (rules: OperationRules, writes = false) => {
    if (rules.publicNetwork === "open" && cfg.refuseOpenNetwork) {
      throw new Error(
        'The open public network is refused: the device-docker plugin setting refuseOpenNetwork is true. Set extensionConfig."device-docker".refuseOpenNetwork to false, or have the org switch its cloud network to the allowlist.',
      );
    }
    if (writes && rules.writeRoots !== "instance") {
      throw new SandboxScopeDeniedError(
        "device-docker confines no directory inside its container: write roots must be the whole instance",
      );
    }
    if (rules.outsideSandbox === true) {
      throw new SandboxScopeDeniedError(
        "device-docker has no owner and runs nothing outside its sandbox",
      );
    }
  };

  /** The public network of `rules` as the egress proxy takes it. */
  const proxyConfig = (rules: OperationRules) => ({
    mode: rules.publicNetwork === "open" ? ("open-public" as const) : ("allowlist" as const),
    hosts: rules.publicNetwork === "open" ? [] : [...rules.publicNetwork.allowlist],
    deniedCidrs: egressDenied(),
  });

  type Ticket = { token: number };

  /**
   * Puts the rules of a call in force on the instance's egress proxy (the highest committed
   * generation controls the public network of the instance, and a narrower network
   * closes what already runs before the call answers). With a `tag` the private hosts belong to
   * that command and the tag is registered (the record that it ran); without, they are the
   * instance's (device services). Answers whether this call registered the tag and when it was
   * first registered. The proxy must run: callers heal or resume first.
   */
  const applyRules = async (
    name: string,
    ticket: Ticket,
    rules: OperationRules,
    signal: AbortSignal,
    tag?: string,
    keepPrivate = false,
  ): Promise<{ created: boolean; startedAt: string }> => {
    checkRules(rules);
    const config = proxyConfig(rules);
    const reply = await egressControl(
      name,
      "apply",
      {
        config,
        token: ticket.token,
        ticket,
        // a file call has no private hosts of its own to give: the instance's stay as they are
        ...(!keepPrivate && { privateHosts: [...rules.privateHosts] }),
        ...(tag !== undefined && { tag }),
      },
      signal,
    );
    // The first retries after a restart acknowledge a retained tag while leaving
    // recovery closed. All policy installations must acknowledge the requested digest.
    if (
      reply.closedReplay === true &&
      (tag === undefined || reply.created !== false || typeof reply.startedAt !== "string")
    ) {
      throw new Error("Invalid retained command acknowledgement.");
    }
    // An equal-generation replay may keep extra denials. The acknowledgement
    // must still include all current interface and deployment ranges.
    const extra = reply.retainedDeniedCidrs;
    if (extra !== undefined) {
      if (
        tag === undefined ||
        reply.created !== false ||
        reply.closedReplay === true ||
        !Array.isArray(extra) ||
        !extra.every((range) => typeof range === "string")
      ) {
        throw new Error("Invalid retained network denials.");
      }
      config.deniedCidrs.push(...extra);
    }
    const expected =
      reply.closedReplay === true
        ? egressAllowDigest({ mode: "allowlist", hosts: [], deniedCidrs: config.deniedCidrs })
        : egressAllowDigest(config);
    if (reply.digest !== expected) {
      throw new Error(
        "device-docker: the egress proxy acknowledged different rules than the ones sent",
      );
    }
    return {
      created: reply.created !== false,
      startedAt: typeof reply.startedAt === "string" ? reply.startedAt : new Date().toISOString(),
    };
  };

  class UnfencedProxyError extends Error {}

  // The first shared observation of a call is at the proxy, before the asynchronous
  // Docker checks. A failed apply never takes out a new ticket on a later incarnation.
  async function reserve(
    name: string,
    token: number,
    signal: AbortSignal,
    initial = false,
  ): Promise<Ticket> {
    const { ticket } = await egressControl(name, "reserve", { initial, token }, signal);
    // Never send rules to a legacy proxy that would silently ignore the generation.
    if (!ticket || typeof ticket !== "object" || !("token" in ticket) || ticket.token !== token)
      throw new UnfencedProxyError("The proxy did not issue a fenced network policy ticket.");
    return ticket as Ticket;
  }

  async function reserveRunning(h: SandboxHandle, token: number, signal: AbortSignal) {
    await test.beforeReservation?.();
    try {
      const ticket = await reserve(h.id, token, signal);
      await test.afterReservation?.();
      return ticket;
    } catch (e) {
      // Recovery may replace an older image. Only a newly fenced initial ticket can proceed.
      if (
        !(
          e instanceof NotRunningError ||
          e instanceof SandboxGoneError ||
          e instanceof UnfencedProxyError
        )
      )
        throw e;
      return undefined;
    }
  }

  async function prepare(
    h: SandboxHandle,
    rules: OperationRules,
    signal: AbortSignal,
    tag?: string,
    keepPrivate = false,
  ) {
    checkRules(rules);
    const token = requireFence(h.networkFence);
    const ticket = await reserveRunning(h, token, signal);
    const order = await recover(h, signal, { token, ticket });
    if (order === "gone") throw new SandboxGoneError("The sandbox is gone.");
    await test.beforeApply?.();
    return applyRules(h.id, order, rules, signal, tag, keepPrivate);
  }

  async function resume(
    h: SandboxHandle,
    signal: AbortSignal,
    rules: OperationRules,
  ): Promise<"resumed" | "gone"> {
    signal.throwIfAborted();
    checkRules(rules);
    const token = requireFence(h.networkFence);
    const ticket =
      handleFence(h) !== undefined ? await reserveRunning(h, token, signal) : undefined;
    const order = await recover(h, signal, { token, ticket });
    if (order === "gone") return order;
    await applyRules(h.id, order, rules, signal);
    return "resumed";
  }

  type Reservation = { token: number; ticket: Ticket | undefined };
  function recover(h: SandboxHandle, signal: AbortSignal): Promise<"gone" | undefined>;
  function recover(
    h: SandboxHandle,
    signal: AbortSignal,
    reservation: Reservation,
  ): Promise<"gone" | Ticket>;
  async function recover(h: SandboxHandle, signal: AbortSignal, reservation?: Reservation) {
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
    const created = labelFence(labels);
    if (reservation && created !== null && reservation.token < created) {
      throw new StaleFenceError("device-docker: stale network fence", { current: created });
    }
    // a replacement under the same name is not the instance the handle names (§5.3)
    if (!sameIncarnation(h, labels)) return "gone";
    // made before device-provider@2: recreated on the current image (LABEL_SERVICES)
    if (labels[LABEL_SERVICES] !== SERVICES_VERSION) return "gone";
    // An internal network made by an earlier version (a host gateway on the bridge), or a lost
    // proxy without its volume, answers "gone" as well: the kernel recreates the instance on the
    // same files.
    const proxy = await ensureEgressRunning(h.id, signal, created ?? 0);
    if (!proxy) return "gone";
    // Validate against the recovered watermark before waking a suspended sandbox.
    // The first slot cannot overwrite a policy of the same generation published during recovery.
    let ticket = reservation?.ticket;
    if (reservation && (!ticket || proxy === "replaced")) {
      await test.beforeRecoveryReservation?.();
      ticket = await reserve(h.id, reservation.token, signal, true);
    } else if (ticket && (c.State.Paused || !c.State.Running)) {
      // Another holder may have suspended both containers and recovered just the
      // proxy after our reservation. Validate the original epoch without reissuing.
      const reply = await egressControl(h.id, "reserve", { token: ticket.token, ticket }, signal);
      if (reply.validated !== true)
        throw new Error("The proxy did not validate the original ticket.");
    }
    try {
      // A `docker pause`d container still reports Running, but exec answers 409: unpause it.
      if (c.State.Paused) await unpause(h.id, signal);
      else if (!c.State.Running) await start(h.id, signal);
    } catch (e) {
      if (isStatus(e, 404)) return "gone";
      throw e;
    }
    return ticket;
  }

  const stderrOf = (r: RunResult) => r.stderr.toString("utf8").trim().slice(0, 500);

  /** The environment of one command: its own proxy credentials under the caller's variables. */
  const commandEnv = (h: SandboxHandle, tag: string, env: Record<string, string> | undefined) => {
    const merged: Record<string, string> = { ...taggedProxyEnv(h.id, tag) };
    for (const [k, v] of Object.entries(env ?? {})) {
      if (!ENV_KEY_RE.test(k)) throw new Error(`invalid environment variable name: ${k}`);
      merged[k] = v;
    }
    return Object.entries(merged).map(([k, v]) => `${k}=${v}`);
  };

  /** What the egress proxy knows of a command's private-network use (never fails the caller). */
  const reportOf = async (
    h: SandboxHandle,
    tag: string,
    signal = AbortSignal.timeout(EGRESS_APPLY_TIMEOUT_MS),
  ) => {
    try {
      await test.beforeReport?.();
      const reply = await egressControl(h.id, "report", { tag }, signal);
      const exit = reply.exit as { code?: unknown; timedOut?: unknown } | null | undefined;
      return {
        network: networkReport(reply),
        stopped: reply.stopped === true,
        launched: reply.launched === true,
        known: typeof reply.startedAt === "string" || reply.launched === true,
        exit:
          exit !== null &&
          exit !== undefined &&
          (exit.code === null || Number.isSafeInteger(exit.code)) &&
          (exit.timedOut === undefined || (exit.timedOut === true && exit.code === null))
            ? {
                code: exit.code as number | null,
                ...(exit.timedOut && { timedOut: true as const }),
              }
            : undefined,
      };
    } catch {
      // A failed report is inconclusive, so do not claim an unobserved launch or exit.
      return { network: undefined, known: true, exit: undefined, stopped: false, launched: false };
    }
  };

  /**
   * One command, waited for: the rules of its call go to the egress proxy first (which also
   * registers its tag), then the wrapper runs under `ctl` as the sandbox user with its own proxy
   * credentials. The private hosts it was refused and reached come back in `network`.
   */
  const execCommand = async (
    h: SandboxHandle,
    given: ExecRequest,
    signal: AbortSignal,
  ): Promise<ExecResult> => {
    signal.throwIfAborted();
    const req = parseExecRequest(given);
    const issued = deviceExecTagTime(req.tag);
    if (issued === null || issued > Date.now() + CLOCK_SKEW_MS)
      throw new Error("Invalid or future command tag.");
    if (req.background !== undefined)
      throw new Error("Foreground exec cannot carry background fields.");
    checkRules(req.rules, true);
    const env = commandEnv(h, req.tag, req.env);
    const registered = await prepare(h, req.rules, signal, req.tag);
    if (!registered.created) throw new Error("This command tag already ran.");
    await test.beforeLaunch?.();
    const r = await autoStart(h, signal, async () => {
      return run(h.id, {
        cmd: execArgv(req.tag, req.command, req.timeoutMs),
        user: SANDBOX_USER,
        env,
        imagePath: true,
        cwd: req.cwd ?? "/workspace",
        maxOutputBytes: req.maxOutputBytes,
        timeoutMs: req.timeoutMs,
        signal,
        kill: () => abortCommand(h, req.tag),
        incarnation: h,
      });
    });
    // The wrapper also returns 137 when it has no numeric child exit. Retry
    // only the read, within the original report budget. Without evidence an
    // ambiguous wrapper status cannot establish a numeric command exit.
    const budget = AbortSignal.timeout(EGRESS_APPLY_TIMEOUT_MS);
    let report = await reportOf(h, req.tag, budget);
    if (r.exitCode === 137 && report.exit === undefined && !budget.aborted) {
      const retry = await reportOf(h, req.tag, budget);
      if (retry.exit !== undefined) report = retry;
    }
    const { network, exit } = report;
    return {
      exitCode: r.exitCode === 137 && exit?.code !== 137 ? null : r.exitCode,
      stdout: decodeOutput(r.stdout, r.truncated),
      stderr: decodeOutput(r.stderr, r.truncated),
      truncated: r.truncated,
      timedOut: r.timedOut,
      ...(network !== undefined && { network }),
    };
  };

  /** Runs one of the background script's ops in the container, as the sandbox user. */
  const backgroundOp = (
    h: SandboxHandle,
    op: "launch" | "status" | "tail" | "verify" | "cancel",
    request: unknown,
    signal: AbortSignal,
    o: Pick<RunOpts, "cwd" | "env"> = {},
  ) =>
    run(h.id, {
      cmd: ["/usr/bin/python3", "-I", "-c", BACKGROUND_SCRIPT, op],
      user: SANDBOX_USER,
      imagePath: true,
      stdin: Buffer.from(`${JSON.stringify(request)}\n`),
      maxOutputBytes: 1024 * 1024,
      timeoutMs: 30_000,
      signal,
      incarnation: h,
      ...o,
    });

  /**
   * Starts one command in the background: the rules and the tag go to the egress proxy (which
   * records when the tag first ran) and the supervisor is launched once per tag.
   */
  const startCommand = async (
    h: SandboxHandle,
    given: ExecRequest,
    signal: AbortSignal,
  ): Promise<{ startedAt: string }> => {
    signal.throwIfAborted();
    const req = parseExecRequest(given);
    const issued = deviceExecTagTime(req.tag);
    if (issued === null || issued > Date.now() + CLOCK_SKEW_MS)
      throw new Error("Invalid or future command tag.");
    checkRules(req.rules, true);
    const env = commandEnv(h, req.tag, req.env);
    if (req.background && req.background.retainUntilMs <= Date.now())
      throw new Error("Output retention has expired.");
    const registered = await prepare(h, req.rules, signal, req.tag);
    if (!registered.created) {
      if (!(await reportOf(h, req.tag)).launched)
        throw new Error("Command launch has not been confirmed.");
      return { startedAt: registered.startedAt };
    }
    await test.beforeLaunch?.();
    return autoStart(h, signal, async () => {
      const r = await backgroundOp(
        h,
        "launch",
        {
          tag: req.tag,
          command: req.command,
          seconds: req.timeoutMs / 1000,
          background: req.background,
          maxOut: req.maxOutputBytes,
        },
        signal,
        { env, cwd: req.cwd ?? "/workspace" },
      );
      if (r.aborted) throw abortReason(signal);
      if (r.exitCode !== 0) {
        throw new Error(`device-docker: starting the background command failed: ${stderrOf(r)}`);
      }
      return { startedAt: registered.startedAt };
    });
  };

  /**
   * Runs `fn` on a running instance only (never starts one): a stopped container answers
   * `undefined`, since nothing runs in it; a missing one throws `SandboxGoneError`.
   */
  const ifRunning = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof NotRunningError) return undefined;
      throw e;
    }
  };

  const statusOf = async (h: SandboxHandle, tag: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!SANDBOX_TAG_RE.test(tag)) throw new Error("invalid sandbox tag");
    const r = await ifRunning(() => backgroundOp(h, "status", { tag }, signal));
    // A stopped instance runs nothing: whatever ran there has ended. Whether the tag ever ran is
    // the proxy's record on its volume, read by starting the proxy alone (nothing of the sandbox
    // starts; the proxy begins closed and is left running, as a resume would find it).
    if (r === undefined) {
      const { State } = await checkIncarnation(h, signal);
      const fence = (await instanceFence(h.id, signal, false)) ?? 0;
      if (!(await ensureEgressRunning(h.id, signal, fence))) {
        // only a recreate gives this instance its network back: its records cannot be read
        throw new Error("Command history is unavailable.");
      }
      const { known, exit, launched, stopped } = await reportOf(h, tag);
      if (exit !== undefined) return execStatus({ state: "exited", ...exit }, known);
      if (known && (State.Running || (!launched && !stopped))) return { state: "running" } as const;
      return known
        ? ({ state: "exited", exitCode: null } as const)
        : ({ state: "unknown" } as const);
    }
    if (r.aborted) throw abortReason(signal);
    if (r.exitCode !== 0) throw new Error(`cannot read the status of ${tag}: ${stderrOf(r)}`);
    const answer = parseStatusAnswer(r.stdout.toString("utf8"));
    const { network, known } = await reportOf(h, tag);
    // Registration without launch is unresolved until cancellation or a supervisor receipt.
    return execStatus(answer, known, network);
  };

  const tailOf = async (
    h: SandboxHandle,
    args: { tag: string; fromByte: number; maxBytes: number },
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    if (!SANDBOX_TAG_RE.test(args.tag)) throw new Error("invalid sandbox tag");
    const empty = { stdout: "", stderr: "", nextByte: args.fromByte, truncated: false };
    if (!Number.isSafeInteger(args.fromByte) || args.fromByte < 0) {
      throw new RangeError("fromByte must be a non-negative integer");
    }
    const max = Math.min(
      DEVICE_BACKGROUND_TAIL_MAX_BYTES,
      Math.max(DEVICE_BACKGROUND_TAIL_MIN_BYTES, Math.trunc(args.maxBytes)),
    );
    const r = await ifRunning(() =>
      backgroundOp(h, "tail", { tag: args.tag, from: args.fromByte, max }, signal),
    );
    if (r === undefined) return empty;
    if (r.aborted) throw abortReason(signal);
    if (r.exitCode !== 0) throw new Error(`cannot read the output of ${args.tag}: ${stderrOf(r)}`);
    return parseTailAnswer(r.stdout.toString("utf8"));
  };

  // The caller's signal is already aborted. Retry both lost delivery and
  // incomplete verification independently. If the proxy is unreachable,
  // notify this supervisor directly while still owing the durable stop.
  async function abortCommand(h: SandboxHandle, tag: string) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await killTags(h, [tag], AbortSignal.timeout(5000));
        if (result.stopped.includes(tag)) return;
      } catch {
        log?.warn("Could not deliver or verify the foreground stop.");
      }
      if (attempt === 0) {
        await backgroundOp(h, "cancel", { tag }, AbortSignal.timeout(3000)).catch(() =>
          log?.warn("Direct command cancellation failed. Retrying the durable stop."),
        );
      }
    }
    // The kernel reconciles unconfirmed tags through kill(). An aborted
    // exec must still resolve with the output collected before the stop.
    log?.warn("Foreground stop remains unverified. Retry cancellation of the exact tag.");
  }

  /** Record cancellation first. Never restart siblings if proof is unavailable. */
  const killTags = async (
    h: SandboxHandle,
    tags: string[],
    signal: AbortSignal,
  ): Promise<{ killed: string[]; stopped: string[] }> => {
    signal.throwIfAborted();
    // A UUIDv7 tombstone cannot prove that a protocol-8 operation stopped.
    for (const tag of tags) {
      if (deviceExecTagTime(tag) === null) throw new Error("Invalid sandbox tag. Expected UUIDv7.");
    }
    if (tags.length === 0) return { killed: [], stopped: [] };
    const stopped = [...new Set(tags)];
    if (tags.length > 1000) throw new Error("Too many command tags.");
    await checkIncarnation(h, signal);
    const fence = (await instanceFence(h.id, signal, false)) ?? 0;
    if (!(await ensureEgressRunning(h.id, signal, fence))) {
      throw new Error("The command history volume is unavailable.");
    }
    await test.beforeStop?.();
    const reply = await egressControl(h.id, "stop", { tags: stopped }, signal);
    if (JSON.stringify(reply.stopped) !== JSON.stringify(stopped)) {
      throw new Error("The egress proxy did not record every stop.");
    }
    const within = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    let r: RunResult | undefined;
    try {
      await test.beforeVerify?.();
      r = await ifRunning(() => backgroundOp(h, "verify", { tags: stopped }, within));
    } catch (e) {
      if (e instanceof SandboxGoneError) throw e;
      signal.throwIfAborted();
      log?.warn("Targeted cancellation could not be verified. Retry the stop.");
      return { killed: [], stopped: [] };
    }
    if (r === undefined) {
      // Docker also returns 409 when an operator freezes the container with docker pause.
      // Its live processes would continue on unpause. Keep the stop owed in that case.
      const c = await api.json<{ State: { Running: boolean } }>(
        "GET",
        `/containers/${enc(h.id)}/json`,
        { signal },
      );
      return { killed: [], stopped: c.State.Running ? [] : stopped };
    }
    signal.throwIfAborted();
    if (r.exitCode !== 0 || r.aborted || r.truncated) return { killed: [], stopped: [] };
    const verified: unknown = JSON.parse(r.stdout.toString("utf8"));
    if (!Array.isArray(verified)) throw new Error("Invalid command stop verification.");
    const confirmed = stopped.filter((t) => verified.includes(t));
    const live = Array.isArray(reply.live) ? reply.live : [];
    return { killed: confirmed.filter((t) => live.includes(t)), stopped: confirmed };
  };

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
    // the egress proxy holds the public network to an allowlist, and admits listed private hosts
    declarations: {
      owner: false,
      outsideSandbox: false,
      privateHosts: true,
      egressAllowlist: true,
      hostServices: false,
    },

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
      await ensureVolume({ Name: n.bg, Labels: baseLabels(name, "bg") }, signal);
      return { id: name };
    },

    async destroyFileSystem(fs, signal) {
      await destroyFileSystemByName(fs.id, signal);
    },

    destroyFileSystemByName,

    async create({ name, image, limits, rules, fileSystem, signal, fence }) {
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
      checkRules(rules);
      const token = requireFence(fence);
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
      await ensureVolume({ Name: v.bg, Labels: baseLabels(fileSystem.id, "bg") }, signal);
      // An old instance of the same name (the kernel exited before recording the handle...):
      // replace the instance; the file system stays. Unless it carries a higher fence token than
      // this call: then a newer holder made or updated it, and this create is stale (§5.2; a check
      // then act, Docker has no conditional remove, so the handle's identity check closes the
      // rest, §5.3).
      await refuseStale(name, "create", token, signal, true);
      await removeInstance(name, signal);
      // the pre-isolation service state (the sandbox user's: the agent could read it) goes now;
      // best effort, the file system's destroy removes it too
      await api.json("DELETE", `/volumes/${enc(v.legacySvc)}`, { signal }).catch(() => undefined);
      try {
        // The sandbox joins only its internal network, which has no exit; its egress proxy is the
        // only other member and joins the shared network for the outbound leg.
        await ensureSharedNetwork(signal);
        await ensureInternalNetwork(name, signal);
        // the proxy retains command records across instance replacement
        await ensureVolume({ Name: n.egressConf, Labels: baseLabels(name, "egress-conf") }, signal);
        if (!(await createEgress(name, signal, false, token))) {
          throw new Error(`device-docker: the egress config volume ${n.egressConf} went away`);
        }

        const ticket = await reserve(name, token, signal, true);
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
            Env: sandboxEnv(name),
            Labels: {
              ...baseLabels(name, "sandbox"),
              [LABEL_SERVICES]: SERVICES_VERSION,
              [LABEL_FENCE]: String(token),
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
              NetworkMode: n.network,
              // One profile for every instance: room for browsers and other shared-memory users.
              ShmSize: shmBytes(limits),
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
                // the background commands' records (the sandbox user's own, like its commands)
                { Type: "volume", Source: v.bg, Target: BACKGROUND_DIR },
                {
                  Type: "volume",
                  Source: n.egressConf,
                  Target: "/var/lib/capybara/history",
                  ReadOnly: true,
                },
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
        // the proxy starts closed: the instance's baseline rules open what they allow, nothing more
        await applyRules(name, ticket, rules, signal);
      } catch (e) {
        // No cleanup when aborted: a new lock holder may already use the same name; leftovers go
        // with the next create or destroyByName. The cleanup drops the instance only.
        if (!signal.aborted && !(e instanceof StaleFenceError)) {
          await removeInstance(name, AbortSignal.timeout(60_000)).catch(() => undefined);
        }
        throw e;
      }
      // the handle names this incarnation (§5.3): every later call checks the container's label
      return { id: name, fence: token } as SandboxHandle;
    },

    resume: (h, args, signal) => resume(h, signal, args.rules),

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

    exec: execCommand,

    startBackground: startCommand,

    backgroundStatus: (h, args, signal) => statusOf(h, args.tag, signal),

    backgroundTail: tailOf,

    kill: (h, args, signal) => killTags(h, args.tags, signal),

    async readFile(h, { path, maxBytes, rules }, signal) {
      signal.throwIfAborted();
      checkPath(path);
      const want = maxBytes + 1;
      const r = await fileOp(
        h,
        {
          cmd: ["/bin/sh", "-c", READ_SCRIPT, "capybara-read", path, String(want)],
          user: SANDBOX_USER,
          maxOutputBytes: want + STDERR_ROOM,
        },
        signal,
        rules,
      );
      if (r.exitCode === 3 || r.exitCode === 4) return null;
      if (r.exitCode !== 0) throw new Error(`cannot read ${path}: ${stderrOf(r)}`);
      const truncated = r.stdout.byteLength > maxBytes;
      const data = truncated ? r.stdout.subarray(0, maxBytes) : r.stdout;
      return { data: new Uint8Array(data), truncated };
    },

    async writeFile(h, { path, bytes, rules }, signal) {
      signal.throwIfAborted();
      checkPath(path);
      checkRules(rules, true);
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
            String(bytes.byteLength),
          ],
          user: skills ? ROOT_USER : SANDBOX_USER,
          stdin: bytes,
          maxOutputBytes: STDERR_ROOM,
        },
        signal,
        rules,
      );
      if (r.exitCode !== 0) throw new Error(`cannot write ${path}: ${stderrOf(r)}`);
    },

    async stat(h, { path, rules }, signal) {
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
        rules,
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
     * does not cover, including when OperationRules.publicNetwork changes kind).
     */
    async ensureService(h, spec, opts, signal) {
      checkRules(opts.rules);
      if (spec.host) throw new SandboxScopeDeniedError("This instance cannot start host services.");
      if (opts.ifRunning === true) {
        // never starts anything: a stopped instance has no proxy to give rules to
        const token = requireFence(h.networkFence);
        const ticket = await reserveRunning(h, token, signal);
        const { State } = await checkIncarnation(h, signal);
        if (!ticket) {
          if (!State.Running) return stoppedService(spec.name);
          throw new Error("Cannot verify the network fence without a running proxy.");
        }
        await applyRules(h.id, ticket, opts.rules, signal);
        return manageStatus(h, "ensure", spec.name, signal, {
          stdin: managerRequest(spec, { ifRunning: true }),
        });
      }
      // the service runs under the instance's rules (its proxy variables carry no command tag)
      await prepare(h, opts.rules, signal);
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
