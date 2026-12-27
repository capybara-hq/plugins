// Host validation, allowlist & private-host parsing, digests, refusal types, and tag helpers.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { coversHost, publicSuffixWildcard } from "../host-rules.mjs";
import { canonicalV6, deniedList } from "./address.mjs";
import { METADATA_HOST_NAMES } from "./cidrs.mjs";

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A command tag (plugin-sdk's SANDBOX_TAG_RE). */
export const TAG_RE = /^[a-z0-9-]{1,64}$/;

/** Proxy modes. */
// capybara:allow-module-state read-only constant list (egress proxy container, not the kernel)
export const MODES = Object.freeze(["open-public", "allowlist"]);

/**
 * The reasons a refusal names, in the words of the device sandbox proxy that plugin-sdk's
 * `sandboxProxyRefusalLayer` reads (copied: this container carries no SDK;
 * test/egress-proxy-refusals.test.ts maps each through the SDK): a closed address or a host no
 * allowlist entry can name is the `address` layer, a host off the list the `device` layer.
 */
// capybara:allow-module-state read-only constant table (egress proxy container, not the kernel)
export const REFUSAL_REASONS = Object.freeze({
  malformed: "malformed host",
  literal: "address is a private or reserved address",
  resolved: "resolved to a private or reserved address",
  offList: "host is not on the allow list",
  fakeIp: "resolved by a fake-IP resolver and encrypted DNS did not answer",
});

export class Refused extends Error {
  /**
   * @param {number} status 400 malformed, 403 not allowed, 502 cannot resolve or connect
   * @param {string} message the English text the client gets as the body
   * @param {string} [reason] one of {@link REFUSAL_REASONS}: the status phrase, and the reason a
   *   recorded refusal carries (none for a failed lookup or connect)
   */
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

/** A host for logs: quoted, every non-printable-ASCII character escaped, so nothing can forge log lines. */
export const q = (s) =>
  JSON.stringify(String(s)).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** Normalise a host name: lowercase, without trailing dots and IPv6 brackets. */
export function normalizeHost(host) {
  let h = String(host).trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/** Whether a host is on the allowlist: exact, or `*.x` for any subdomain of x (not x). Never an IP literal. */
export function hostAllowed(host, allowHosts) {
  const h = normalizeHost(host);
  if (h === "" || isIP(h) !== 0) return false;
  return allowHosts.some((p) => publicSuffixWildcard(p) === null && coversHost(p, h));
}

/**
 * Why a normalised host name is not a public DNS name (null when it is): the shape rules of
 * plugin-sdk's validateAllowHost without the wildcard (lowercase LDH labels, at least two labels,
 * a top-level label starting with a letter, no .local / .internal / .localhost).
 */
export function publicNameError(h) {
  if (h.length === 0 || h.length > 253) return "host name is empty or too long";
  const labels = h.split(".");
  if (!labels.every((l) => LABEL.test(l))) return "host name is malformed";
  if (labels.length < 2) return "single-label host names are not allowed";
  const tld = labels[labels.length - 1];
  if (!/^[a-z]/.test(tld)) return "host name is malformed";
  if (["local", "internal", "localhost"].includes(tld)) {
    return "internal-only domains (.local, .internal, .localhost) are not allowed";
  }
  return null;
}

/**
 * Why `h` is not a valid allowlist entry (null when it is): plugin-sdk's validateAllowHost (an
 * exact lowercase public name, or `*.` followed by one).
 * @param {unknown} h
 */
export function allowHostError(h) {
  if (typeof h !== "string" || h.length === 0) return "host must be a non-empty string";
  if (h.length > 253) return "host must be at most 253 characters";
  const name = h.startsWith("*.") ? h.slice(2) : h;
  return publicNameError(name);
}

const sortedUnique = (list) => [...new Set(list)].sort();

/**
 * The digest of a public network (pure): sha256 over the mode, the hosts and the denied ranges,
 * each list sorted and without duplicates. The provider computes the same (src/provider.ts
 * `egressAllowDigest`) and accepts an apply only when the proxy answers with it.
 * @param {{ mode: string; hosts: readonly string[]; deniedCidrs: readonly string[] }} c
 */
export function allowDigest(c) {
  const canonical = JSON.stringify({
    mode: c.mode,
    hosts: sortedUnique(c.hosts),
    deniedCidrs: sortedUnique(c.deniedCidrs),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

// An admission is stable across changes to Docker's local interfaces. The
// effective policy digest above still includes every denial installed on the wire.
export function rulesDigest(token, config, hosts = []) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        token,
        mode: config.mode,
        hosts: sortedUnique(config.hosts),
        privateHosts: sortedUnique(hosts.map(({ host, port }) => JSON.stringify([host, port]))),
      }),
    )
    .digest("hex");
}

/** Whether `v` is a valid fence token: a non-negative safe integer. */
export function isFence(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/**
 * Validates the public network sent through the control socket: a mode, its hosts (an allowlist
 * may be empty: nothing public is reachable) and the denied ranges, each a CIDR. One bad entry
 * refuses the whole message. Returns the normalized config.
 * @param {unknown} raw
 * @returns {{ mode: "open-public" | "allowlist"; hosts: string[]; deniedCidrs: string[] }}
 */
export function parseAllowConfig(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("The egress rules must be a JSON object { mode, hosts, deniedCidrs }.");
  }
  if (!MODES.includes(raw.mode)) {
    throw new Error(`The egress mode must be one of ${MODES.join(", ")}.`);
  }
  const hosts = raw.hosts ?? [];
  if (!Array.isArray(hosts)) throw new Error("The allowlist must be a JSON array of host names.");
  for (const h of hosts) {
    const err = allowHostError(h);
    if (err !== null) throw new Error(`Invalid allowlist host ${q(h)}: ${err}.`);
  }
  const deniedCidrs = raw.deniedCidrs ?? [];
  deniedList(deniedCidrs);
  return {
    mode: raw.mode,
    hosts: raw.mode === "allowlist" ? [...hosts] : [],
    deniedCidrs: [...deniedCidrs],
  };
}

/** The key two spellings of one host share (IPv6 literals in canonical groups). */
function hostKey(h) {
  const n = normalizeHost(h);
  if (isIP(n) === 6) return canonicalV6(n) ?? n;
  return n;
}

function parseBracketedPrivateHost(entry) {
  const end = entry.indexOf("]");
  if (end < 0) return null;
  const host = entry.slice(1, end);
  const rest = entry.slice(end + 1);
  let port = null;
  if (rest !== "") {
    if (!rest.startsWith(":")) return null;
    port = rest.slice(1);
  }
  return isIP(host) === 6 ? { host, port } : null;
}

function parseHostOrV4PrivateHost(entry) {
  let host = entry;
  let port = null;
  const colon = entry.indexOf(":");
  if (colon >= 0) {
    host = entry.slice(0, colon);
    port = entry.slice(colon + 1);
  }
  if (host.length === 0 || host.length > 253) return null;
  if (/^[0-9.]+$/.test(host)) {
    return isIP(host) === 4 ? { host, port } : null;
  }
  return host.split(".").every((l) => HOST_LABEL_RE.test(l)) ? { host, port } : null;
}

function parsePrivatePort(port) {
  if (port === null) return null;
  if (!/^[1-9][0-9]{0,4}$/.test(port)) return undefined;
  const num = Number(port);
  return num > 65535 ? undefined : num;
}

/**
 * One private host entry (plugin-sdk's `validatePrivateHost` shapes): a lowercase hostname, an
 * IPv4 literal or an IPv6 literal, optionally followed by `:port` (an IPv6 literal with a port is
 * bracketed). Null when it is none of these.
 * @param {unknown} entry
 * @returns {{ host: string; port: number | null } | null}
 */
export function parsePrivateHost(entry) {
  if (typeof entry !== "string" || entry.length === 0 || entry.length > 261) return null;
  let parsed;
  if (entry.startsWith("[")) {
    parsed = parseBracketedPrivateHost(entry);
  } else if ((entry.match(/:/g) ?? []).length > 1) {
    parsed = isIP(entry) === 6 ? { host: entry, port: null } : null;
  } else {
    parsed = parseHostOrV4PrivateHost(entry);
  }
  if (parsed === null) return null;
  const port = parsePrivatePort(parsed.port);
  if (port === undefined) return null;
  // cloud metadata names are never private hosts (defense in depth: the kernel's parser refuses them too)
  if (METADATA_HOST_NAMES.includes(parsed.host)) return null;
  return { host: hostKey(parsed.host), port };
}

/**
 * The private hosts of a call (`rules.privateHosts`), parsed. One malformed entry refuses the
 * whole list.
 * @param {unknown} list
 * @returns {{ host: string; port: number | null }[]}
 */
export function parsePrivateHosts(list) {
  if (!Array.isArray(list)) throw new Error("privateHosts must be a JSON array of host entries.");
  return list.map((e) => {
    const p = parsePrivateHost(e);
    if (p === null) throw new Error(`Invalid private host ${q(e)}.`);
    return p;
  });
}

/**
 * Whether a call that lists `entries` admits `host` on `port`: an entry without a port admits every
 * port of its host, one with a port only that port.
 * @param {readonly { host: string; port: number | null }[]} entries
 * @param {string} host
 * @param {number | undefined} port
 */
export function privateAdmits(entries, host, port) {
  const k = hostKey(host);
  return entries.some((e) => e.host === k && (e.port === null || e.port === port));
}

/**
 * The command a proxy request belongs to: the provider gives each command it runs a proxy URL with
 * the credentials `capybara:<tag>` (the command's tag, never a secret: the proxy authenticates
 * nobody), which HTTP clients send as `Proxy-Authorization: Basic …`. Null for any other header (a
 * device service, a client that dropped the credentials): such a request is held to the instance's
 * private hosts and reported to no command.
 * @param {unknown} header
 */
export function operationTag(header) {
  if (typeof header !== "string") return null;
  const m = /^Basic ([A-Za-z0-9+/=]{1,128})$/.exec(header.trim());
  if (m === null) return null;
  const decoded = Buffer.from(m[1], "base64").toString("latin1");
  const t = /^capybara:([a-z0-9-]{1,64})$/.exec(decoded);
  return t === null ? null : t[1];
}
