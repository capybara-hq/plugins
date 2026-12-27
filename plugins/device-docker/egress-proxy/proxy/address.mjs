// IP address parsing, CIDR validation, and address classification (public / private / closed).
import { BlockList, isIP } from "node:net";
import { blockedRange, metadataRange, privateRange } from "./cidrs.mjs";

/** IPv6 text -> 8 numbers of 16 bits; null when it does not parse. */
export function v6Groups(ip) {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // trailing dotted IPv4 (::ffff:1.2.3.4)
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    const b = m[2].split(".").map(Number);
    s = `${m[1]}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...tail].map((g) => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

export const v4Of = (hi, lo) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

/** IPv6 text in the canonical groups the address tables are written in; null when it is none. */
export function canonicalV6(ip) {
  const g = v6Groups(ip);
  return g === null ? null : g.map((x) => x.toString(16)).join(":");
}

/**
 * The deployment's extra denied ranges as a BlockList: each entry is an IPv4 or IPv6 CIDR
 * (`203.0.113.0/24`, `2001:db8::/32`; a single address is `/32` or `/128`). Throws on anything
 * else, so a bad list stops the proxy instead of leaving the ranges open.
 * @param {unknown} cidrs
 */
export function deniedList(cidrs) {
  if (!Array.isArray(cidrs)) throw new Error("The denied CIDRs must be a JSON array of strings.");
  const list = new BlockList();
  for (const c of cidrs) {
    const m = typeof c === "string" ? /^([^/]+)\/(\d{1,3})$/.exec(c) : null;
    const family = m ? isIP(m[1]) : 0;
    const prefix = m ? Number(m[2]) : -1;
    const maxPrefix = family === 4 ? 32 : 128;
    if (!m || family === 0 || prefix > maxPrefix) {
      throw new Error(
        `Invalid denied CIDR ${JSON.stringify(c)}: expected an IPv4 or IPv6 CIDR such as 203.0.113.0/24.`,
      );
    }
    list.addSubnet(m[1], prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/**
 * Whether `ip` falls in the deployment's denied ranges only (`denied`, {@link deniedList}), the
 * embedded IPv4 of the IPv6 forms {@link isForbiddenAddress} names included. Unparseable is denied.
 * @param {string} ip
 * @param {BlockList} denied
 */
export function inDenied(ip, denied) {
  const family = isIP(ip);
  if (family === 4) return denied.check(ip, "ipv4");
  if (family !== 6) return true;
  const g = v6Groups(ip);
  if (g === null) return true;
  const canonical = g.map((x) => x.toString(16)).join(":");
  if (denied.check(canonical, "ipv6")) return true;
  const zeros = (from, to) => g.slice(from, to).every((x) => x === 0);
  const v4 = (hi, lo) => denied.check(v4Of(hi, lo), "ipv4");
  if (zeros(0, 5) && (g[5] === 0xffff || g[5] === 0)) return v4(g[6], g[7]);
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(g[6], g[7]);
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return v4(g[6], g[7]);
  if (g[0] === 0x2002) return v4(g[1], g[2]);
  return false;
}

/**
 * Whether connecting to a resolved IP is forbidden: `CLOSED_CIDRS` (the SDK's closed classes,
 * NAT64 closed whatever it embeds), plus `denied` (the deployment's ranges, {@link deniedList}),
 * which also judge the IPv4 address an IPv6 form embeds (IPv4-mapped ::ffff:0:0/96,
 * IPv4-compatible ::/96, SIIT ::ffff:0:0:0/96, NAT64 64:ff9b::/96, 6to4 2002::/16). Anything
 * unrecognised is forbidden.
 * @param {string} ip
 * @param {BlockList} [denied]
 */
export function isForbiddenAddress(ip, denied) {
  const family = isIP(ip);
  if (family === 4) return blockedRange.check(ip, "ipv4") || (denied?.check(ip, "ipv4") ?? false);
  if (family !== 6) return true;
  const canonical = canonicalV6(ip);
  if (canonical === null) return true;
  if (blockedRange.check(canonical, "ipv6")) return true;
  return denied === undefined ? false : inDenied(ip, denied);
}

function addressKey(ip, family) {
  if (family === 4) return ip;
  if (family === 6) return canonicalV6(ip);
  return null;
}

/**
 * How an address is judged: `public` (open to the public network), `private` (a private, CGNAT or
 * ULA address: reachable only for a host the call lists) or `closed` (everything else, the
 * metadata and link-local addresses, loopback, the deployment's `denied` ranges and anything
 * unrecognised: never admitted).
 * @param {string} ip
 * @param {BlockList} [denied]
 * @returns {"public" | "private" | "closed"}
 */
export function addressClass(ip, denied) {
  if (!isForbiddenAddress(ip, denied)) return "public";
  if (denied !== undefined && inDenied(ip, denied)) return "closed";
  const family = isIP(ip);
  const key = addressKey(ip, family);
  if (key === null) return "closed";
  const kind = family === 4 ? "ipv4" : "ipv6";
  if (metadataRange.check(key, kind)) return "closed";
  return privateRange.check(key, kind) ? "private" : "closed";
}
