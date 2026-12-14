import type { Server } from "node:http";
import type { BlockList, Server as NetServer, Socket } from "node:net";

/** open-public: any public host, any port, SOCKS; allowlist: listed hosts (none when empty), any port, SOCKS. */
export type EgressProxyMode = "open-public" | "allowlist";

export interface PrivateHostEntry {
  /** Normalized (IPv6 in canonical groups). */
  host: string;
  /** Null: every port. */
  port: number | null;
}

export interface EgressProxyConfig {
  /** Default "allowlist" for a state (fail closed), "open-public" for a bare listener. */
  mode?: EgressProxyMode;
  /** Allowed host names (allowlist); ignored in open-public mode. */
  allowHosts?: string[];
  /** The deployment's extra denied ranges (IPv4 / IPv6 CIDRs), refused in every mode. */
  deniedCidrs?: string[];
  /** The instance's private hosts until the first untagged apply. */
  privateHosts?: string[];
  /** The create-time fence lower bound; default 0. */
  fence?: number;
  /** Test only: host name -> pinned IP (exempt from the private address check; allowlist still needs the list). */
  testHosts?: Record<string, string>;
  /** Where the records of the commands that ran live (the container's /config/tags); none in tests. */
  tagsDir?: string;
  /** The device's background records volume (read only); answers exit codes. */
  exitDir?: string;
  lookup?: (host: string) => Promise<{ address: string }[]>;
  /** Encrypted DNS for fake-IP answers; default {@link createEncryptedDns} with the SDK's endpoints. */
  encryptedDns?: EncryptedDns;
  /** Receives one English line per refusal; default console.warn. */
  log?: (msg: string) => void;
  /** The state shared with the other listener and the control socket; default one of its own. */
  state?: EgressState;
  /** Test seam: the transport `connectAny` dials with. */
  connect?: (opts: { host: string; port: number; allowHalfOpen: boolean }) => Socket;
}

/** The public network in force; replaced as a whole by `apply`. */
export interface EgressPolicy {
  readonly mode: EgressProxyMode;
  readonly allowHosts: readonly string[];
  readonly deniedCidrs: readonly string[];
  readonly denied: BlockList;
  readonly digest: string;
}

export interface EgressEntry {
  readonly host: string;
  readonly port: number | undefined;
  readonly tag: string | null;
  readonly pinned: boolean;
  private: boolean;
  ip: string | null;
  revoked: boolean;
  readonly sockets: Set<Socket>;
}

export interface EgressState {
  validate(token: number, ticket: { token: number; epoch: string; sequence: number }): void;
  reserve(token: number, initial?: boolean): { token: number; epoch: string; sequence: number };
  retire(tag: string): void;
  live(tag: string): boolean;
  isStopped(tag: string): boolean;
  stop(tags: string[]): string[];
  readonly policy: EgressPolicy;
  readonly testHosts: Record<string, string>;
  /** Admitted connections whose client side has not closed. */
  readonly connections: number;
  /** The current network high-water mark. */
  readonly fence: number;
  /** The private hosts the command `tag` (null: the instance) may reach. */
  privateHostsOf(tag: string | null): readonly PrivateHostEntry[];
  recordAsk(tag: string | null, host: string): void;
  recordAccess(tag: string | null, host: string): void;
  /** What the command refused and reached on the private network so far; not forgotten. */
  report(tag: string): {
    asks: string[];
    privateAccess: string[];
    startedAt: string | null;
    exit: { code: number | null; timedOut?: true } | null;
    launched: boolean;
  };
  admit(
    host: string,
    client: Socket,
    closed?: import("node:events").EventEmitter,
    from?: { tag?: string | null; port?: number },
  ): EgressEntry;
  keep(entry: EgressEntry, up: Socket): boolean;
  /**
   * Puts the rules of a call in force (public network replaced, private hosts of `tag` or of the
   * instance replaced) and closes what they no longer cover. Resolves with the public network's
   * digest and, for a tag, whether this call registered it and when it first was.
   */
  apply(
    token: number,
    config: unknown,
    privateHosts?: unknown,
    tag?: string | null,
    ticket?: { token: number; epoch: string; sequence: number },
  ): Promise<{
    digest: string;
    created?: boolean;
    startedAt?: string;
    closedReplay?: true;
    retainedDeniedCidrs?: string[];
  }>;
}

export interface AllowConfig {
  mode: EgressProxyMode;
  hosts: string[];
  deniedCidrs: string[];
}

export function isFence(v: unknown): v is number;
export function parsePrivateHost(entry: unknown): PrivateHostEntry | null;
export function parsePrivateHosts(list: unknown): PrivateHostEntry[];
export function privateAdmits(
  entries: readonly PrivateHostEntry[],
  host: string,
  port: number | undefined,
): boolean;
export function addressClass(ip: string, denied?: BlockList): "public" | "private" | "closed";
/** A copy of plugin-sdk's DEVICE_PRIVATE_CIDRS. */
export const PRIVATE_CIDRS: readonly string[];
/** A copy of plugin-sdk's DEVICE_METADATA_CIDRS. */
export const METADATA_CIDRS: readonly string[];

export function allowHostError(h: unknown): string | null;
export function allowDigest(c: {
  mode: string;
  hosts: readonly string[];
  deniedCidrs: readonly string[];
}): string;
export function parseAllowConfig(raw: unknown): AllowConfig;
export function createEgressState(cfg?: EgressProxyConfig): EgressState;
export function createControlServer(state: EgressState): NetServer;
export function controlRequest(path: string, request: unknown): Promise<Record<string, unknown>>;
export function inDenied(ip: string, denied: BlockList): boolean;

export const MODES: readonly EgressProxyMode[];
/** A copy of plugin-sdk's OPEN_PUBLIC_DENIED_CIDRS: every closed address, in both modes. */
export const CLOSED_CIDRS: readonly string[];
/** A copy of plugin-sdk's SANDBOX_FAKE_IP_DNS. */
export const FAKE_IP_DNS: {
  readonly fakeIpCidr: string;
  readonly endpoints: readonly string[];
  readonly timeoutMs: number;
  readonly cacheTtlCapSeconds: number;
  readonly cacheMaxNames: number;
};
/** The refusal when a fake-IP answer could not be resolved through encrypted DNS. */
export const FAKE_IP_REFUSAL: string;
/** The reasons a refusal names (the status phrase), in the SDK's sandbox proxy vocabulary. */
export const REFUSAL_REASONS: Readonly<{
  malformed: string;
  literal: string;
  resolved: string;
  offList: string;
  fakeIp: string;
}>;
/** The command tag of a `Proxy-Authorization` header (`capybara:<tag>`), or null. */
export function operationTag(header: unknown): string | null;
export interface EncryptedDns {
  resolve(name: string): Promise<string[]>;
}
export function isFakeIp(address: string): boolean;
export function dnsQuery(name: string, qtype: 1 | 28): Buffer;
export function dnsAnswers(
  raw: Uint8Array,
  qtype: 1 | 28,
): { addresses: string[]; ttl: number | null };
export function createEncryptedDns(seams?: {
  endpoints?: readonly string[];
  ca?: string | Buffer;
  fetch?: (url: string, query: Uint8Array, timeoutMs: number) => Promise<Uint8Array>;
  clock?: () => number;
}): EncryptedDns & { cacheSize(): number };
/** The deployment's denied CIDRs as a BlockList; throws on an entry that is not a CIDR. */
export function deniedList(cidrs: readonly string[]): BlockList;
export function isForbiddenAddress(ip: string, denied?: BlockList): boolean;
export function normalizeHost(host: string): string;
export function hostAllowed(host: string, allowHosts: string[]): boolean;
export function publicNameError(host: string): string | null;
export function resolveTarget(
  host: string,
  opts: {
    mode?: EgressProxyMode;
    allowHosts: string[];
    testHosts: Record<string, string>;
    lookup: (host: string) => Promise<{ address: string }[]>;
    /** The deployment's denied ranges ({@link deniedList}). */
    denied?: BlockList;
    /** Re-resolves a fake-IP answer; without it such an answer is refused. */
    encryptedDns?: EncryptedDns;
    /** The private hosts the call lists. */
    privateHosts?: readonly PrivateHostEntry[];
    /** The target port (a private host entry may name one). */
    port?: number;
    /** Called with a private host that was refused / admitted. */
    onAsk?: (host: string) => void;
    onAccess?: (host: string) => void;
  },
): Promise<string[]>;
export function connectAny(
  ips: string[],
  port: number,
  timeoutMs?: number,
  /** The transport; tests inject a fake so the per-attempt deadline is deterministic. */
  connectFn?: (opts: { host: string; port: number; allowHalfOpen: boolean }) => Socket,
): Promise<Socket>;
export function createEgressProxy(cfg: EgressProxyConfig): Server;
export function createSocksProxy(
  cfg: EgressProxyConfig & {
    /** Absolute deadline for the handshake and any refusal reply, default 30 000 ms. */
    handshakeMs?: number;
  },
): NetServer;
export function main(env?: Record<string, string | undefined>): {
  http: Server;
  socks: NetServer;
  control: NetServer;
  state: EgressState;
};
