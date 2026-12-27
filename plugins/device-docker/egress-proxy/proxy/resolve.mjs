// Target admission, DNS resolution with fake-IP fallback, and checked-IP dialing.
import { lookup as dnsLookup } from "node:dns/promises";
import { connect, isIP } from "node:net";
import { addressClass } from "./address.mjs";
import { METADATA_HOST_NAMES } from "./cidrs.mjs";
import { FAKE_IP_REFUSAL, isFakeIp } from "./dns.mjs";
import {
  hostAllowed,
  normalizeHost,
  parsePrivateHost,
  privateAdmits,
  publicNameError,
  REFUSAL_REASONS,
  Refused,
} from "./rules.mjs";

export const defaultLookup = (h) => dnsLookup(h, { all: true, verbatim: true });
export const defaultLog = (msg) => console.warn(msg);

/** The refusal when the list changed while a connection was being opened. */
export const CHANGED_REFUSAL = (h) =>
  `Outbound access to ${h} is blocked: the sandbox egress allowlist changed while connecting.`;
/** A refusal because the list changed while connecting: the host is off the list now. */
export const changed = (h) => new Refused(403, CHANGED_REFUSAL(h), REFUSAL_REASONS.offList);

function offListRefusal(h, allowHosts) {
  return new Refused(
    403,
    `Outbound access to ${h} is blocked by the sandbox egress allowlist. Allowed hosts: ${allowHosts.join(", ") || "(none)"}. An org admin can add it to the org's allowlist.`,
    REFUSAL_REASONS.offList,
  );
}

function resolveIpLiteral(h, opts, mode, listed) {
  const cls = addressClass(h, opts.denied);
  if (cls === "public") {
    if (mode === "open-public") return [h];
    throw offListRefusal(h, opts.allowHosts);
  }
  if (cls === "private") {
    if (listed) {
      opts.onAccess?.(h);
      return [h];
    }
    opts.onAsk?.(h);
    throw new Refused(
      403,
      `Outbound access to ${h} is blocked: it is a private or reserved address (a private host must be listed for the command).`,
      REFUSAL_REASONS.literal,
    );
  }
  throw new Refused(
    403,
    `Outbound access to ${h} is blocked: it is a private or reserved address.`,
    REFUSAL_REASONS.literal,
  );
}

function assertPublicNameShape(h, opts) {
  const err = publicNameError(h);
  if (err === null) return;
  // a single label or an internal domain may name a private host: a person can allow it
  if (parsePrivateHost(h) !== null && !METADATA_HOST_NAMES.includes(h)) opts.onAsk?.(h);
  throw new Refused(403, `Outbound access to ${h} is blocked: ${err}.`, REFUSAL_REASONS.malformed);
}

async function lookupAddresses(h, opts) {
  let addrs;
  try {
    addrs = await opts.lookup(h);
  } catch {
    throw new Refused(502, `Cannot resolve ${h}.`);
  }
  if (addrs.length === 0) throw new Refused(502, `Cannot resolve ${h}.`);
  // A fake-IP resolver's answer is never dialled: the name is resolved again through encrypted
  // DNS, and only that answer counts (judged like any resolved address below).
  if (!addrs.some((a) => isFakeIp(a.address))) return addrs;
  let real;
  try {
    if (!opts.encryptedDns) throw new Error("no encrypted DNS");
    real = await opts.encryptedDns.resolve(h);
  } catch {
    throw new Refused(403, FAKE_IP_REFUSAL, REFUSAL_REASONS.fakeIp);
  }
  if (real.length === 0) throw new Refused(502, `Cannot resolve ${h}.`);
  return real.map((address) => ({ address }));
}

function judgeResolvedAddresses(h, addrs, opts, listed, publicOk) {
  const classes = addrs.map((a) => addressClass(a.address, opts.denied));
  if (classes.includes("closed")) {
    throw new Refused(
      403,
      `Outbound access to ${h} is blocked: it resolves to a private or reserved address.`,
      REFUSAL_REASONS.resolved,
    );
  }
  if (classes.includes("private")) {
    if (!listed) {
      opts.onAsk?.(h);
      throw new Refused(
        403,
        `Outbound access to ${h} is blocked: it resolves to a private or reserved address (a private host must be listed for the command).`,
        REFUSAL_REASONS.resolved,
      );
    }
    opts.onAccess?.(h);
  }
  // a listed name that resolves to a public address is still held to the public network
  if (classes.includes("public") && !publicOk) throw offListRefusal(h, opts.allowHosts);
  return addrs.map((a) => a.address);
}

/**
 * Decide which IPs may be connected to: host check for the public network and the private hosts ->
 * resolve -> every address judged. Returns every checked address (in resolution order).
 * `privateHosts` (parsed entries) and `port` decide whether a private address is admitted;
 * `onAsk(host)` is called for a private host that was refused, `onAccess(host)` for one admitted.
 * @param {{ mode?: "open-public" | "allowlist"; allowHosts: string[]; testHosts: Record<string, string>; lookup: (h: string) => Promise<{ address: string }[]>; denied?: import("node:net").BlockList; encryptedDns?: { resolve(name: string): Promise<string[]> }; privateHosts?: readonly { host: string; port: number | null }[]; port?: number; onAsk?: (host: string) => void; onAccess?: (host: string) => void }} opts
 */
export async function resolveTarget(host, opts) {
  const mode = opts.mode ?? "open-public";
  const raw = String(host);
  // Control characters, spaces and other bytes no host name or IP literal contains.
  if (!/^[\x21-\x7e]+$/.test(raw) || /[/\\@?#%]/.test(raw)) {
    throw new Refused(400, "Malformed host name.", REFUSAL_REASONS.malformed);
  }
  const h = normalizeHost(raw);
  const pinned = Object.hasOwn(opts.testHosts, h) ? opts.testHosts[h] : undefined;
  const listed = privateAdmits(opts.privateHosts ?? [], h, opts.port);
  if (isIP(h) !== 0) return resolveIpLiteral(h, opts, mode, listed);
  // A name must have the shape of a public DNS name (pinned test names and listed private hosts,
  // which may be a single label or an internal domain, excepted).
  if (pinned === undefined && !listed) assertPublicNameShape(h, opts);
  const publicOk = mode === "open-public" || hostAllowed(h, opts.allowHosts);
  if (!listed && !publicOk) throw offListRefusal(h, opts.allowHosts);
  if (pinned !== undefined) return [pinned];
  const addrs = await lookupAddresses(h, opts);
  return judgeResolvedAddresses(h, addrs, opts, listed, publicOk);
}

/** Each address gets this long to connect before the next one is tried. */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * Connect to the checked addresses in turn; resolve with the first that connects, else reject with
 * the last error. Each attempt is bounded by AbortSignal.timeout (plugins use no timers).
 * @param {string[]} ips
 * @param {number} port
 * @param {number} [timeoutMs]
 * @param {typeof connect} [connectFn] the transport; tests inject a fake so the deadline does not
 *   depend on the host routing the address
 */
export function connectAny(ips, port, timeoutMs = CONNECT_TIMEOUT_MS, connectFn = connect) {
  return new Promise((resolve, reject) => {
    const attempt = (i, lastError) => {
      if (i >= ips.length) {
        reject(lastError ?? new Error("no address"));
        return;
      }
      const s = connectFn({ host: ips[i], port, allowHalfOpen: true });
      const deadline = AbortSignal.timeout(timeoutMs);
      const onTimeout = () => {
        const e = Object.assign(new Error(`connect to ${ips[i]}:${port} timed out`), {
          code: "ETIMEDOUT",
        });
        s.destroy(e);
      };
      deadline.addEventListener("abort", onTimeout, { once: true });
      s.once("connect", () => {
        deadline.removeEventListener("abort", onTimeout);
        s.removeAllListeners("error");
        resolve(s);
      });
      s.once("error", (e) => {
        deadline.removeEventListener("abort", onTimeout);
        s.destroy();
        attempt(i + 1, e);
      });
    };
    attempt(0, undefined);
  });
}
