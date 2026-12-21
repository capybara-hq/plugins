// Capybara sandbox egress proxy: one per device instance, on an internal network shared only with
// that instance's sandbox; its other leg joins the outbound network.
//
// The public network (device-provider@2 `rules.publicNetwork`), always replaceable in place:
// - open-public: any public host name (shape as validateAllowHost, no list), and IP literals when
//   the address is public; any port; HTTP by absolute URL, CONNECT and a SOCKS listener on
//   SOCKS_PORT (default 1080). ALLOW_HOSTS is ignored.
// - allowlist: hosts from ALLOW_HOSTS (JSON array of names, rules as plugin-sdk's
//   validateAllowHost: an exact name, or `*.example.com` for any subdomain, not example.com
//   itself); any port; HTTP, CONNECT and the SOCKS listener. IP literals are refused. An empty list
//   reaches nothing public: the proxy starts that way (MODE allowlist, no hosts, no private hosts),
//   so before the provider has applied the rules of a call the instance fails closed.
// The SOCKS listener speaks SOCKS5 (no-auth, CONNECT only; ATYP domain / IPv4 / IPv6) and SOCKS4a
// (CONNECT only; for `socat ... SOCKS4A:`).
//
// Addresses (every mode): resolve, then check EVERY resolved IP against the SDK's address classes
// (copies of plugin-sdk's OPEN_PUBLIC_DENIED_CIDRS, DEVICE_PRIVATE_CIDRS and DEVICE_METADATA_CIDRS,
// and the deployment's own ranges, DENIED_CIDRS, a JSON array of CIDRs from the plugin's
// `deniedCidrs` setting). A public address follows the public network. A private address (private,
// CGNAT, ULA) is admitted only for a host the call's `privateHosts` lists (a name or IP literal,
// optionally `host:port`); an unlisted one is refused and reported as an ask, a listed one reached
// is reported as private access. Metadata and link-local, loopback and every other closed class,
// and the deployment's denied ranges, are never admitted, whatever is listed (the instance's own
// loopback never goes through the proxy: NO_PROXY). One closed address refuses the name (this
// blocks DNS rebinding such as 10.0.0.1.nip.io). Then connect to an address that was checked, never
// resolving a second time; when the first cannot be reached the next checked one is tried. A name
// the system resolver answers with a fake IP (198.18.0.0/15, a fake-IP router or proxy) is
// resolved again through DNS-over-HTTPS (FAKE_IP_DNS, a copy of plugin-sdk's SANDBOX_FAKE_IP_DNS)
// and only that answer is judged and dialled; when encrypted DNS fails the name is refused and the
// fake address is never dialled.
//
// In-place changes: a control socket (CONTROL_SOCKET, default /run/egress/control.sock, a Unix
// socket on a tmpfs only this container reaches; the sandbox reaches the proxy only on its TCP
// ports) takes the rules of a call from `node proxy.mjs control apply` (one JSON line on stdin),
// started by the provider through the Docker exec API:
// `{ token, ticket, config: { mode, hosts, deniedCidrs }, privateHosts, tag? }`. The public network replaces the
// one in force as a whole (generation first, ticket within that generation), and every admitted connection the
// new rules no longer cover (resolving, connecting or tunnelling) is closed before the reply, so a
// narrowing applies at once to running commands and services. `privateHosts` belongs to `tag` (the
// command: its requests carry the proxy credentials `capybara:<tag>`, see operationTag) or, without
// a tag, to the instance (requests without credentials: device services, SOCKS). The same call
// registers the tag, which `control report` answers with the private hosts that command was refused
// (`asks`) and reached (`privateAccess`), deduplicated, at most 20 each; a report never forgets.
// Only the fence and tag records persist: a proxy that restarts is closed again until the next
// apply. A tag's record (a file on the instance's config volume, TAGS_DIR) is how the provider
// knows the command ran: a second apply of a registered tag answers `created: false`.
//
// Dependency-free, Node >= 22. Error text reaches the model (through curl / pip output): English.
import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect, createServer as createNetServer, isIP } from "node:net";
import { join } from "node:path";
import { coversHost, publicSuffixWildcard } from "./host-rules.mjs";

// This file runs in the egress proxy container (not in the kernel process); the module-level
// objects below are constant tables, read-only after start.

/**
 * Every address closed in open-public mode, in both modes: the SDK's `OPEN_PUBLIC_DENIED_CIDRS`
 * (plugin-sdk `network-classes.ts`, computed from its address-class table: private, CGNAT, ULA,
 * link-local, metadata, loopback, multicast, broadcast, unspecified, NAT64 and reserved, with the
 * embedded IPv6 forms expanded), copied because this container carries no SDK.
 * `test/egress-proxy-classes.test.ts` keeps the copy equal to the SDK's list.
 */
// capybara:allow-module-state read-only constant table (egress proxy container, not the kernel)
export const CLOSED_CIDRS = Object.freeze([
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "168.63.129.16/32",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "::/104",
  "::a00:0/104",
  "::6440:0/106",
  "::7f00:0/104",
  "::a83f:8110/128",
  "::a9fe:0/112",
  "::ac10:0/108",
  "::c000:0/120",
  "::c000:200/120",
  "::c058:6300/120",
  "::c0a8:0/112",
  "::c612:0/111",
  "::c633:6400/120",
  "::cb00:7100/120",
  "::e000:0/99",
  "::1:0:0/96",
  "::2:0:0/95",
  "::4:0:0/94",
  "::8:0:0/93",
  "::10:0:0/92",
  "::20:0:0/91",
  "::40:0:0/90",
  "::80:0:0/89",
  "::100:0:0/88",
  "::200:0:0/87",
  "::400:0:0/86",
  "::800:0:0/85",
  "::1000:0:0/84",
  "::2000:0:0/83",
  "::4000:0:0/82",
  "::8000:0:0/82",
  "::c000:0:0/83",
  "::e000:0:0/84",
  "::f000:0:0/85",
  "::f800:0:0/86",
  "::fc00:0:0/87",
  "::fe00:0:0/88",
  "::ff00:0:0/89",
  "::ff80:0:0/90",
  "::ffc0:0:0/91",
  "::ffe0:0:0/92",
  "::fff0:0:0/93",
  "::fff8:0:0/94",
  "::fffc:0:0/95",
  "::fffe:0:0/96",
  "::ffff:0:0/104",
  "::ffff:a00:0/104",
  "::ffff:6440:0/106",
  "::ffff:7f00:0/104",
  "::ffff:a83f:8110/128",
  "::ffff:a9fe:0/112",
  "::ffff:ac10:0/108",
  "::ffff:c000:0/120",
  "::ffff:c000:200/120",
  "::ffff:c058:6300/120",
  "::ffff:c0a8:0/112",
  "::ffff:c612:0/111",
  "::ffff:c633:6400/120",
  "::ffff:cb00:7100/120",
  "::ffff:e000:0/99",
  "::1:0:0:0/80",
  "::2:0:0:0/79",
  "::4:0:0:0/78",
  "::8:0:0:0/77",
  "::10:0:0:0/76",
  "::20:0:0:0/75",
  "::40:0:0:0/74",
  "::80:0:0:0/73",
  "::100:0:0:0/72",
  "::200:0:0:0/71",
  "::400:0:0:0/70",
  "::800:0:0:0/69",
  "::1000:0:0:0/68",
  "::2000:0:0:0/67",
  "::4000:0:0:0/66",
  "::8000:0:0:0/66",
  "::c000:0:0:0/67",
  "::e000:0:0:0/68",
  "::f000:0:0:0/69",
  "::f800:0:0:0/70",
  "::fc00:0:0:0/71",
  "::fe00:0:0:0/72",
  "::ff00:0:0:0/73",
  "::ff80:0:0:0/74",
  "::ffc0:0:0:0/75",
  "::ffe0:0:0:0/76",
  "::fff0:0:0:0/77",
  "::fff8:0:0:0/78",
  "::fffc:0:0:0/79",
  "::fffe:0:0:0/80",
  "::ffff:0:0:0/104",
  "::ffff:0:a00:0/104",
  "::ffff:0:6440:0/106",
  "::ffff:0:7f00:0/104",
  "::ffff:0:a83f:8110/128",
  "::ffff:0:a9fe:0/112",
  "::ffff:0:ac10:0/108",
  "::ffff:0:c000:0/120",
  "::ffff:0:c000:200/120",
  "::ffff:0:c058:6300/120",
  "::ffff:0:c0a8:0/112",
  "::ffff:0:c612:0/111",
  "::ffff:0:c633:6400/120",
  "::ffff:0:cb00:7100/120",
  "::ffff:0:e000:0/99",
  "::ffff:1:0:0/96",
  "::ffff:2:0:0/95",
  "::ffff:4:0:0/94",
  "::ffff:8:0:0/93",
  "::ffff:10:0:0/92",
  "::ffff:20:0:0/91",
  "::ffff:40:0:0/90",
  "::ffff:80:0:0/89",
  "::ffff:100:0:0/88",
  "::ffff:200:0:0/87",
  "::ffff:400:0:0/86",
  "::ffff:800:0:0/85",
  "::ffff:1000:0:0/84",
  "::ffff:2000:0:0/83",
  "::ffff:4000:0:0/82",
  "::ffff:8000:0:0/81",
  "0:0:0:1::/64",
  "0:0:0:2::/63",
  "0:0:0:4::/62",
  "0:0:0:8::/61",
  "0:0:0:10::/60",
  "0:0:0:20::/59",
  "0:0:0:40::/58",
  "0:0:0:80::/57",
  "0:0:0:100::/56",
  "0:0:0:200::/55",
  "0:0:0:400::/54",
  "0:0:0:800::/53",
  "0:0:0:1000::/52",
  "0:0:0:2000::/51",
  "0:0:0:4000::/50",
  "0:0:0:8000::/49",
  "0:0:1::/48",
  "0:0:2::/47",
  "0:0:4::/46",
  "0:0:8::/45",
  "0:0:10::/44",
  "0:0:20::/43",
  "0:0:40::/42",
  "0:0:80::/41",
  "0:0:100::/40",
  "0:0:200::/39",
  "0:0:400::/38",
  "0:0:800::/37",
  "0:0:1000::/36",
  "0:0:2000::/35",
  "0:0:4000::/34",
  "0:0:8000::/33",
  "0:1::/32",
  "0:2::/31",
  "0:4::/30",
  "0:8::/29",
  "0:10::/28",
  "0:20::/27",
  "0:40::/26",
  "0:80::/25",
  "0:100::/24",
  "0:200::/23",
  "0:400::/22",
  "0:800::/21",
  "0:1000::/20",
  "0:2000::/19",
  "0:4000::/18",
  "0:8000::/17",
  "1::/16",
  "2::/15",
  "4::/14",
  "8::/13",
  "10::/12",
  "20::/11",
  "40::/10",
  "80::/9",
  "100::/8",
  "200::/7",
  "400::/6",
  "800::/5",
  "1000::/4",
  "2001::/23",
  "2001:db8::/32",
  "2002::/24",
  "2002:a00::/24",
  "2002:6440::/26",
  "2002:7f00::/24",
  "2002:a83f:8110::/48",
  "2002:a9fe::/32",
  "2002:ac10::/28",
  "2002:c000::/40",
  "2002:c000:200::/40",
  "2002:c058:6300::/40",
  "2002:c0a8::/32",
  "2002:c612::/31",
  "2002:c633:6400::/40",
  "2002:cb00:7100::/40",
  "2002:e000::/19",
  "3fff::/20",
  "4000::/2",
  "8000::/1",
]);

// capybara:allow-module-state address table built once at start, read-only (proxy container)
const blocked = new BlockList();
for (const cidr of CLOSED_CIDRS) {
  const [address, prefix] = cidr.split("/");
  blocked.addSubnet(address, Number(prefix), address.includes(":") ? "ipv6" : "ipv4");
}

/**
 * The private ranges an instance may reach for a listed host: the SDK's `DEVICE_PRIVATE_CIDRS`
 * (private, CGNAT and ULA with their embedded IPv6 forms), copied; `test/egress-proxy-classes.test.ts`
 * keeps the copy equal.
 */
// capybara:allow-module-state read-only constant table (egress proxy container, not the kernel)
export const PRIVATE_CIDRS = Object.freeze([
  "192.168.0.0/16",
  "::ffff:c0a8:0/112",
  "::ffff:0:c0a8:0/112",
  "::c0a8:0/112",
  "2002:c0a8::/32",
  "172.16.0.0/12",
  "::ffff:ac10:0/108",
  "::ffff:0:ac10:0/108",
  "::ac10:0/108",
  "2002:ac10::/28",
  "100.64.0.0/10",
  "::ffff:6440:0/106",
  "::ffff:0:6440:0/106",
  "::6440:0/106",
  "2002:6440::/26",
  "10.0.0.0/8",
  "::ffff:a00:0/104",
  "::ffff:0:a00:0/104",
  "::a00:0/104",
  "2002:a00::/24",
  "fc00::/7",
]);

/**
 * The addresses never admitted whatever is listed: the SDK's `DEVICE_METADATA_CIDRS` (metadata and
 * link-local with their embedded IPv6 forms), copied and kept equal by the same test. The metadata
 * addresses inside the private ranges (`100.100.100.200` in CGNAT) win over them.
 */
// capybara:allow-module-state read-only constant table (egress proxy container, not the kernel)
export const METADATA_CIDRS = Object.freeze([
  "100.100.100.200/32",
  "::ffff:6464:64c8/128",
  "::ffff:0:6464:64c8/128",
  "::6464:64c8/128",
  "2002:6464:64c8::/48",
  "168.63.129.16/32",
  "::ffff:a83f:8110/128",
  "::ffff:0:a83f:8110/128",
  "::a83f:8110/128",
  "2002:a83f:8110::/48",
  "169.254.169.254/32",
  "::ffff:a9fe:a9fe/128",
  "::ffff:0:a9fe:a9fe/128",
  "::a9fe:a9fe/128",
  "2002:a9fe:a9fe::/48",
  "169.254.0.0/16",
  "::ffff:a9fe:0/112",
  "::ffff:0:a9fe:0/112",
  "::a9fe:0/112",
  "2002:a9fe::/32",
  "fd00:ec2::254/128",
  "fe80::/10",
]);

// capybara:allow-module-state address table built once at start, read-only (proxy container)
const privateRange = new BlockList();
// capybara:allow-module-state address table built once at start, read-only (proxy container)
const metadataRange = new BlockList();
for (const [list, cidrs] of [
  [privateRange, PRIVATE_CIDRS],
  [metadataRange, METADATA_CIDRS],
]) {
  for (const cidr of cidrs) {
    const [address, prefix] = cidr.split("/");
    list.addSubnet(address, Number(prefix), address.includes(":") ? "ipv6" : "ipv4");
  }
}

/** IPv6 text -> 8 numbers of 16 bits; null when it does not parse. */
function v6Groups(ip) {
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

const v4Of = (hi, lo) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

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
    if (!m || family === 0 || prefix > (family === 4 ? 32 : 128)) {
      throw new Error(
        `Invalid denied CIDR ${JSON.stringify(c)}: expected an IPv4 or IPv6 CIDR such as 203.0.113.0/24.`,
      );
    }
    list.addSubnet(m[1], prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/**
 * Whether connecting to a resolved IP is forbidden: {@link CLOSED_CIDRS} (the SDK's closed classes,
 * NAT64 closed whatever it embeds), plus `denied` (the deployment's ranges, {@link deniedList}),
 * which also judge the IPv4 address an IPv6 form embeds (IPv4-mapped ::ffff:0:0/96,
 * IPv4-compatible ::/96, SIIT ::ffff:0:0:0/96, NAT64 64:ff9b::/96, 6to4 2002::/16). Anything
 * unrecognised is forbidden.
 * @param {string} ip
 * @param {BlockList} [denied]
 */
export function isForbiddenAddress(ip, denied) {
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, "ipv4") || (denied?.check(ip, "ipv4") ?? false);
  if (family !== 6) return true;
  const g = v6Groups(ip);
  if (g === null) return true;
  const canonical = g.map((x) => x.toString(16)).join(":");
  if (blocked.check(canonical, "ipv6")) return true;
  return denied === undefined ? false : inDenied(ip, denied);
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

/** IPv6 text in the canonical groups the address tables are written in; null when it is none. */
function canonicalV6(ip) {
  const g = v6Groups(ip);
  return g === null ? null : g.map((x) => x.toString(16)).join(":");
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
  const key = family === 4 ? ip : family === 6 ? canonicalV6(ip) : null;
  if (key === null) return "closed";
  const kind = family === 4 ? "ipv4" : "ipv6";
  if (metadataRange.check(key, kind)) return "closed";
  return privateRange.check(key, kind) ? "private" : "closed";
}

/** Cloud metadata host names: never a private host (plugin-sdk's `validatePrivateHost` refuses them). */
// capybara:allow-module-state read-only constant table (egress proxy container, not the kernel)
const METADATA_HOST_NAMES = Object.freeze([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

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

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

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

class Refused extends Error {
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

// ---- the rules in force, the connection registry and in-place changes -------------------------

/**
 * Why `h` is not a valid allowlist entry (null when it is): plugin-sdk's validateAllowHost (an
 * exact lowercase public name, or `*.` followed by one).
 * @param {unknown} h
 */
export function allowHostError(h) {
  if (typeof h !== "string" || h.length === 0) return "host must be a non-empty string";
  if (h.length > 253) return "host must be at most 253 characters";
  const name = h.startsWith("*.") ? h.slice(2) : h;
  return publicNameError(name) ?? publicSuffixWildcard(h);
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
function rulesDigest(token, config, hosts = []) {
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

const HOST_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The key two spellings of one host share (IPv6 literals in canonical groups). */
function hostKey(h) {
  const n = normalizeHost(h);
  if (isIP(n) === 6) {
    const g = v6Groups(n);
    return g === null ? n : g.map((x) => x.toString(16)).join(":");
  }
  return n;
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
  let host = entry;
  let port = null;
  if (entry.startsWith("[")) {
    const end = entry.indexOf("]");
    if (end < 0) return null;
    host = entry.slice(1, end);
    const rest = entry.slice(end + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return null;
      port = rest.slice(1);
    }
    if (isIP(host) !== 6) return null;
  } else if ((entry.match(/:/g) ?? []).length > 1) {
    if (isIP(entry) !== 6) return null;
  } else {
    const colon = entry.indexOf(":");
    if (colon >= 0) {
      host = entry.slice(0, colon);
      port = entry.slice(colon + 1);
    }
    if (host.length === 0 || host.length > 253) return null;
    if (/^[0-9.]+$/.test(host)) {
      if (isIP(host) !== 4) return null;
    } else if (!host.split(".").every((l) => HOST_LABEL_RE.test(l))) return null;
  }
  if (port !== null && !/^[1-9][0-9]{0,4}$/.test(port)) return null;
  if (port !== null && Number(port) > 65535) return null;
  // cloud metadata names are never private hosts (defense in depth: the kernel's parser refuses them too)
  if (METADATA_HOST_NAMES.includes(host)) return null;
  return { host: hostKey(host), port: port === null ? null : Number(port) };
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

/** The most commands whose private-network reports a proxy keeps (the oldest goes first). */
const MAX_TAGS = 1024;
/** The most hosts each list of a command's report holds. */
const MAX_REPORT_HOSTS = 20;
/** A command tag (plugin-sdk's SANDBOX_TAG_RE). */
const TAG_RE = /^[a-z0-9-]{1,64}$/;

/**
 * The proxy's mutable state, shared by the HTTP and SOCKS listeners and the control socket of one
 * process: the public network in force (`policy`, replaced as a whole, so a check sees the old or
 * the new, never a mix), the private hosts of the instance and of each command, and the registry
 * of admitted connections. An entry is registered when a request names its target, before name
 * resolution, and leaves when its client side closes; it records the normalized host and port, the
 * command's tag, whether it was admitted as a private host and, once connected, the upstream
 * address. `apply` closes every entry the new rules do not cover; a connection still resolving or
 * connecting re-checks the rules in force when its upstream connects (`keep`).
 * `fence` is the create-time lower bound. `tagsDir` (the instance's config volume, which
 * outlives a restart of the instance) holds one file per command tag the proxy has registered, with
 * the time of the registration: the provider's record that the tag ran. `exitDir` (the device's
 * background records volume, read only) answers the exit code of a finished background command.
 * @param {{ mode?: "open-public" | "allowlist"; allowHosts?: string[]; deniedCidrs?: string[]; privateHosts?: string[]; fence?: number; testHosts?: Record<string, string>; tagsDir?: string; exitDir?: string; log?: (msg: string) => void }} cfg
 */
export function createEgressState(cfg = {}) {
  // fail closed: without a mode nothing public is reachable until the first apply
  const mode = cfg.mode ?? "allowlist";
  if (cfg.fence !== undefined && !isFence(cfg.fence)) {
    throw new Error("The start fence must be a non-negative safe integer.");
  }
  // Docker gives one proxy the device name. Only that process writes this volume.
  // Never restore policy from disk. A restarted proxy is closed even at an equal fence.
  const fenceDir = cfg.tagsDir && join(cfg.tagsDir, ".network-fence");
  const fencePath = fenceDir && join(fenceDir, "current");
  let fence = cfg.fence ?? 0;
  let persisted = -1;
  // At most one tag advances a generation. Bind its rules in the same atomic
  // rename as the high-water mark. The launch inode is held by the supervisor.
  let advancingTag = null;
  if (fencePath) {
    try {
      const raw = readFileSync(fencePath, "utf8");
      if (raw.startsWith("{")) {
        const record = JSON.parse(raw);
        if (
          typeof record.tag !== "string" ||
          !TAG_RE.test(record.tag) ||
          typeof record.authority !== "string" ||
          !/^[a-f0-9]{64}$/.test(record.authority)
        )
          throw new Error("Invalid persisted network fence binding.");
        persisted = record.token;
        advancingTag = record;
      } else {
        persisted = Number(raw);
        if (String(persisted) !== raw) throw new Error("Invalid persisted network fence.");
      }
      if (!isFence(persisted)) throw new Error("Invalid persisted network fence.");
      fence = Math.max(fence, persisted);
    } catch (e) {
      // Only a volume never initialized for fencing may lack the record.
      if (e.code !== "ENOENT" || existsSync(fenceDir)) throw e;
    }
  }

  function checkFence(token) {
    if (!isFence(token)) throw new Error("Invalid network fence.");
    if (token < fence) {
      throw Object.assign(new Error("Stale network fence."), { current: fence });
    }
  }

  function stageFence(token, binding) {
    if (fencePath && token > persisted) {
      mkdirSync(fenceDir, { recursive: true, mode: 0o700 });
      const temp = `${fencePath}.tmp`;
      writeFileSync(temp, JSON.stringify(binding ?? token), { mode: 0o600, flush: true });
      return temp;
    }
  }

  function commitFence(token, temp, binding) {
    if (temp) {
      renameSync(temp, fencePath);
      // After rename we must never serve an older generation, even on a disk error.
      try {
        syncTags([fenceDir]);
      } catch {
        process.exit(1);
      }
      persisted = token;
      advancingTag = binding;
    }
    fence = token;
  }
  if (!MODES.includes(mode)) throw new Error(`Unknown egress proxy mode ${JSON.stringify(mode)}.`);
  const testHosts = cfg.testHosts ?? {};
  const log = cfg.log ?? defaultLog;
  const makePolicy = (m, hosts, deniedCidrs) =>
    Object.freeze({
      mode: m,
      allowHosts: Object.freeze(hosts.map((h) => h.toLowerCase())),
      deniedCidrs: Object.freeze([...deniedCidrs]),
      denied: deniedList(deniedCidrs),
      digest: allowDigest({ mode: m, hosts: hosts.map((h) => h.toLowerCase()), deniedCidrs }),
    });
  let policy = makePolicy(
    mode,
    mode === "open-public" ? [] : (cfg.allowHosts ?? []),
    cfg.deniedCidrs ?? [],
  );
  /** The private hosts of the instance: device services and the SOCKS listener (no credentials). */
  let instanceHosts = parsePrivateHosts(cfg.privateHosts ?? []);
  /**
   * Per command tag, oldest first: its private hosts and what it was refused and reached.
   * @type {Map<string, { hosts: { host: string; port: number | null }[]; asks: Set<string>; access: Set<string> }>}
   */
  const tags = new Map();
  /** @type {Set<{ host: string; port: number | undefined; tag: string | null; pinned: boolean; private: boolean; ip: string | null; revoked: boolean; sockets: Set<import("node:net").Socket> }>} */
  const registry = new Set();
  /** Applies run one after another (a later one waits for the earlier to finish). */
  let chain = Promise.resolve();
  const epoch = randomUUID();
  // Recovery always uses the first slot, even when it reaches the proxy
  // after ordinary reservations. Only unchanged rules can reuse that slot.
  let issued = 1;
  let applied = 0;
  // Recovery remembers admission, never the old public or private grants.
  let recoveryBaseline =
    persisted === fence &&
    policy.mode === "allowlist" &&
    policy.allowHosts.length === 0 &&
    instanceHosts.length === 0;
  // Persist both the entry and its parent before acknowledging a barrier.
  function syncTags(children = []) {
    for (const directory of [...children, cfg.tagsDir, join(cfg.tagsDir, "..")]) {
      const fd = openSync(directory, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  }

  /** The time the command `tag` was first registered (the record on the volume), or null. */
  const readTag = (tag) => {
    if (cfg.tagsDir === undefined) return null;
    try {
      const raw = readFileSync(join(cfg.tagsDir, tag), "utf8");
      // Older timestamp-only records still prove a launch, never a rule match.
      return raw.startsWith("{") ? JSON.parse(raw).startedAt : raw || null;
    } catch {
      return null;
    }
  };
  /**
   * The exit record of a background command, from the device's records volume (mounted read only
   * at `exitDir`, the sandbox user's own files): `{ code, timedOut? }`, or null when there is none. It is
   * readable while the sandbox is stopped.
   */
  const readExit = (tag) => {
    if (cfg.exitDir === undefined) return null;
    try {
      const { code, timedOut } = JSON.parse(readFileSync(join(cfg.exitDir, `${tag}.exit`), "utf8"));
      if (timedOut !== undefined)
        return timedOut === true && code === null ? { code, timedOut } : null;
      return code === null || Number.isSafeInteger(code) ? { code } : null;
    } catch {
      return null;
    }
  };

  /** The supervisor publishes this only after the child has started. */
  const readLaunched = (tag) =>
    cfg.exitDir !== undefined && existsSync(join(cfg.exitDir, `${tag}.ran`));

  /** Writes the record of `tag` unless there is one: its time and whether this call wrote it. */
  const registerTag = (tag, token, authority, next, hosts) => {
    const now = new Date().toISOString();
    if (cfg.tagsDir === undefined) return { created: true, startedAt: now };
    mkdirSync(cfg.tagsDir, { recursive: true, mode: 0o700 });
    if (existsSync(join(cfg.tagsDir, `${tag}.stopped`))) {
      throw new Error("This command tag has already been stopped.");
    }
    const path = join(cfg.tagsDir, tag);
    let fd;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
      const raw = readFileSync(path, "utf8");
      const prior = raw.startsWith("{") ? JSON.parse(raw) : null;
      if (
        !prior ||
        typeof prior.startedAt !== "string" ||
        !isFence(prior.token) ||
        prior.token > token
      )
        throw new Error("Invalid command registration.");
      if (token === fence) {
        const binding =
          advancingTag?.token === token && advancingTag.tag === tag ? advancingTag : prior;
        if (binding.authority !== rulesDigest(binding.token, next, hosts))
          throw new Error("Stale network policy on a repeated command.");
      }
      return { created: false, startedAt: prior.startedAt };
    }
    try {
      try {
        writeFileSync(fd, JSON.stringify({ startedAt: now, token, authority }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncTags();
      return { created: true, startedAt: now };
    } catch (e) {
      rollbackTag(tag);
      throw e;
    }
  };

  // Only the serialized apply that created this inode can roll it back. No launch
  // has been acknowledged yet. Stop barriers and prior registrations stay intact.
  function rollbackTag(tag) {
    if (!cfg.tagsDir) return;
    rmSync(join(cfg.tagsDir, tag));
    syncTags();
  }

  /** The command's record, moved to the newest place (created when `create`). */
  const tagRecord = (tag, create) => {
    const had = tags.get(tag);
    if (had !== undefined) {
      tags.delete(tag);
      tags.set(tag, had);
      return had;
    }
    if (!create) return undefined;
    while (tags.size >= MAX_TAGS) tags.delete(tags.keys().next().value);
    const fresh = { hosts: [], asks: new Set(), access: new Set() };
    tags.set(tag, fresh);
    return fresh;
  };
  const retire = (tag) => {
    const record = tagRecord(tag, false);
    if (record) record.hosts = [];
    for (const entry of [...registry]) if (entry.tag === tag) revoke(entry);
  };
  const hostsOf = (tag) => {
    if (tag === null) return instanceHosts;
    const record = tagRecord(tag, false);
    if (record?.hosts.length && cfg.exitDir && existsSync(join(cfg.exitDir, `${tag}.exit`)))
      retire(tag);
    return record?.hosts ?? [];
  };

  const covers = (entry, p) => {
    // pinned test names are exempt from the address checks, as at admission
    // (the closed classes were checked at admission and do not change; the denied ranges can)
    if (entry.ip !== null && !entry.pinned && inDenied(entry.ip, p.denied)) return false;
    if (entry.private) return privateAdmits(hostsOf(entry.tag), entry.host, entry.port);
    return !(p.mode === "allowlist" && !hostAllowed(entry.host, p.allowHosts));
  };
  const revoke = (entry) => {
    entry.revoked = true;
    registry.delete(entry);
    // a reset drops what is still queued for sending (written under the old rules)
    for (const s of entry.sockets) {
      try {
        if (typeof s.resetAndDestroy === "function" && !s.destroyed && !s.connecting) {
          s.resetAndDestroy();
        } else s.destroy();
      } catch {
        s.destroy();
      }
    }
  };

  function checkTicket(token, ticket) {
    if (
      ticket?.token !== token ||
      ticket.epoch !== epoch ||
      !Number.isSafeInteger(ticket.sequence) ||
      ticket.sequence < 1 ||
      ticket.sequence > issued
    )
      throw new Error("Stale network policy ticket.");
  }

  return {
    validate(token, ticket) {
      checkFence(token);
      checkTicket(token, ticket);
      if (token === fence && ticket.sequence <= applied)
        throw new Error("Stale network policy ticket.");
    },
    reserve(token, initial = false) {
      checkFence(token);
      return { token, epoch, sequence: initial ? 1 : ++issued };
    },
    retire,
    live(tag) {
      return readLaunched(tag) && !existsSync(join(cfg.exitDir, `${tag}.exit`));
    },
    isStopped(tag) {
      return !!cfg.tagsDir && existsSync(join(cfg.tagsDir, `${tag}.stopped`));
    },
    // The same event loop admits starts and writes their stop barriers. The sandbox mounts
    // this volume read-only. Its supervisor holds the registration lock across launch.
    stop(tags) {
      if (
        !cfg.tagsDir ||
        !Array.isArray(tags) ||
        tags.length > 1000 ||
        tags.some((tag) => typeof tag !== "string" || !TAG_RE.test(tag))
      ) {
        throw new Error("Invalid stop request.");
      }
      mkdirSync(cfg.tagsDir, { recursive: true, mode: 0o700 });
      const stopped = [...new Set(tags)];
      for (const tag of stopped) {
        writeFileSync(join(cfg.tagsDir, `${tag}.stopped`), "", { mode: 0o600, flush: true });
        retire(tag);
      }
      syncTags();
      return stopped;
    },
    get policy() {
      return policy;
    },
    /** The current network high-water mark. */
    get fence() {
      return fence;
    },
    testHosts,
    /** Admitted connections not yet closed (tests). */
    get connections() {
      return registry.size;
    },
    /** The private hosts the command `tag` (or, null, the instance) may reach. */
    privateHostsOf: hostsOf,
    /**
     * Records that command `tag` was refused the private host `host` (no tag: nothing recorded).
     * @param {string | null} tag
     * @param {string} host
     */
    recordAsk(tag, host) {
      if (tag === null) return;
      const r = tagRecord(tag, true);
      if (r.asks.size < MAX_REPORT_HOSTS) r.asks.add(normalizeHost(host));
    },
    /**
     * Records that command `tag` reached the private host `host`.
     * @param {string | null} tag
     * @param {string} host
     */
    recordAccess(tag, host) {
      if (tag === null) return;
      const r = tagRecord(tag, true);
      if (r.access.size < MAX_REPORT_HOSTS) r.access.add(normalizeHost(host));
    },
    /**
     * What command `tag` was refused and reached on the private network so far; not forgotten.
     * @param {string} tag
     */
    report(tag) {
      const exit = readExit(tag);
      if (exit !== null) retire(tag);
      const r = tagRecord(tag, false);
      return {
        asks: [...(r?.asks ?? [])],
        privateAccess: [...(r?.access ?? [])],
        startedAt: readTag(tag),
        exit,
        launched: readLaunched(tag),
      };
    },
    /**
     * Registers a request for `host` (before resolution) with its client side `client`; the entry
     * leaves the registry when `closed` emits "close" (the client socket, or an HTTP response).
     * `tag` is the command the request belongs to (null: the instance), `port` the target port.
     * @param {string} host
     * @param {import("node:net").Socket} client
     * @param {import("node:events").EventEmitter} [closed]
     * @param {{ tag?: string | null; port?: number }} [from]
     */
    admit(host, client, closed = client, from = {}) {
      const h = normalizeHost(host);
      const entry = {
        host: h,
        port: from.port,
        tag: from.tag ?? null,
        pinned: Object.hasOwn(testHosts, h),
        private: false,
        ip: null,
        revoked: false,
        sockets: new Set([client]),
      };
      registry.add(entry);
      closed.once("close", () => registry.delete(entry));
      return entry;
    },
    /**
     * Records the upstream socket of an admitted entry once it connected; false when the entry was
     * revoked or the rules in force no longer cover it (then the caller drops `up`).
     * @param {ReturnType<this["admit"]>} entry
     * @param {import("node:net").Socket} up
     */
    keep(entry, up) {
      entry.ip = up.remoteAddress ?? null;
      if (entry.revoked || !registry.has(entry) || !covers(entry, policy)) {
        // the caller drops `up` and refuses; the client side stays to receive the refusal
        registry.delete(entry);
        return false;
      }
      entry.sockets.add(up);
      return true;
    },
    /**
     * Puts the rules of a call in force: the public network replaces the one in force (generation
     * first, ticket within that generation) and `privateHosts` replaces the private hosts of `tag` (the command, which
     * is registered by this) or, without a tag, of the instance. In one turn of the serialized
     * chain: validate everything first (nothing changes on a bad message), swap, close every
     * connection the new rules do not cover, then resolve with the public network's digest and,
     * for a tag, whether this call registered it (`created`) and when it first was
     * (`startedAt`): a tag registered before is a command that already ran.
     * @param {unknown} raw
     * @param {unknown} [privateHosts] absent: the instance's hosts stay (a call without a tag)
     * @param {unknown} [tag]
     */
    apply(token, raw, privateHosts = undefined, tag = null, ticket = undefined) {
      const run = chain.then(() => {
        checkFence(token);
        const next = parseAllowConfig(raw);
        // without `privateHosts` the instance's hosts stay (a file call carries no private hosts
        // of its own to give); a command's tag without them has none
        const hosts = privateHosts === undefined ? undefined : parsePrivateHosts(privateHosts);
        if (tag !== null && (typeof tag !== "string" || !TAG_RE.test(tag))) {
          throw new Error("The command tag must be 1 to 64 lowercase letters, digits or hyphens.");
        }
        // Recovery reserves sequence 1 even when this proxy has already applied
        // later tickets. Only kernel rules decide whether a ticket is superseded.
        if (ticket !== undefined) checkTicket(token, ticket);
        const overlap = token === fence && ticket !== undefined && ticket.sequence <= applied;
        const currentRules = { mode: policy.mode, hosts: policy.allowHosts };
        if (overlap) {
          // Commands carry their own private grants. File calls leave the
          // instance grants alone. Only an explicit instance update replaces them.
          const instanceUpdate = tag === null && hosts !== undefined;
          if (
            rulesDigest(token, next, instanceUpdate ? hosts : []) !==
            rulesDigest(token, currentRules, instanceUpdate ? instanceHosts : [])
          )
            throw new Error("Stale network policy ticket.");
        }
        const previous = token === fence ? applied : 0;
        const binding =
          tag === null ? null : { token, tag, authority: rulesDigest(token, next, hosts) };
        const temp = stageFence(token, binding);
        const registered = binding && registerTag(tag, token, binding.authority, next, hosts);
        const replay = registered?.created === false && token === fence;
        if (
          replay &&
          !recoveryBaseline &&
          !overlap &&
          rulesDigest(token, next) !== rulesDigest(token, currentRules)
        )
          throw new Error("Stale network policy on a repeated command.");

        // Neither a late ticket nor a repeated launch may reopen an address.
        // A fresh publication can replace this union with its current denials.
        let retainedDeniedCidrs;
        if (overlap || replay) {
          const current = new Set(next.deniedCidrs);
          const extra = policy.deniedCidrs.filter((cidr) => !current.has(cidr));
          if (extra.length) {
            // Keep the reply below the provider's 128 KiB control limit.
            // On overflow close both families until a fresh publication.
            retainedDeniedCidrs =
              Buffer.byteLength(JSON.stringify(extra)) > 64 * 1024 ? ["0.0.0.0/0", "::/0"] : extra;
            next.deniedCidrs.push(...retainedDeniedCidrs);
          }
        }
        if (replay && recoveryBaseline) {
          // After restart, acknowledge the retained tag with all grants closed.
          policy = makePolicy("allowlist", [], next.deniedCidrs);
          applied = Math.max(applied, ticket?.sequence ?? ++issued);
          return {
            ...registered,
            closedReplay: true,
            digest: policy.digest,
            ...(retainedDeniedCidrs && { retainedDeniedCidrs }),
          };
        }
        const digest = allowDigest(next);
        let replacement;
        try {
          replacement =
            digest === policy.digest ? policy : makePolicy(next.mode, next.hosts, next.deniedCidrs);
          commitFence(token, temp, binding);
        } catch (e) {
          if (registered?.created) rollbackTag(tag);
          throw e;
        }
        recoveryBaseline = false;
        if (tag === null) instanceHosts = hosts ?? instanceHosts;
        else if (registered.created) tagRecord(tag, true).hosts = hosts ?? [];
        applied = Math.max(previous, ticket?.sequence ?? ++issued);
        if (digest !== policy.digest) {
          policy = replacement;
          log(
            `egress network changed: ${next.mode === "open-public" ? "any public host" : next.hosts.join(", ") || "(no public host)"}; extra denied: ${next.deniedCidrs.join(", ") || "(none)"}`,
          );
        }
        for (const entry of [...registry]) {
          if (!covers(entry, policy)) revoke(entry);
        }
        return { digest, ...registered, ...(retainedDeniedCidrs && { retainedDeniedCidrs }) };
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}

/** The longest control request line. */
const CONTROL_MAX_BYTES = 1024 * 1024;
/** A control exchange must finish within this time. */
const CONTROL_DEADLINE_MS = 30_000;

/**
 * The control listener (not listening): one JSON request line per connection,
 * `{"op":"apply","token":N,"ticket":{...},"config":{...},"privateHosts":[...],"tag":T}`, `{"op":"status"}` or
 * `{"op":"report","tag":T}`, answered with one JSON line `{"ok":true,"digest":...}` (status adds
 * `mode`, `hosts` and `fence`; report answers `{"ok":true,"asks":[...],"privateAccess":[...]}`) or
 * `{"ok":false,"error":...}`.
 * @param {ReturnType<typeof createEgressState>} state
 */
export function createControlServer(state) {
  return createNetServer((sock) => {
    let buf = "";
    let done = false;
    const deadline = AbortSignal.timeout(CONTROL_DEADLINE_MS);
    const onDeadline = () => sock.destroy();
    deadline.addEventListener("abort", onDeadline, { once: true });
    sock.once("close", () => deadline.removeEventListener("abort", onDeadline));
    sock.on("error", () => sock.destroy());
    sock.setEncoding("utf8");
    const reply = (body) => sock.end(`${JSON.stringify(body)}\n`);
    const handle = async (line) => {
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        reply({ ok: false, error: "The control request is not JSON." });
        return;
      }
      if (req?.op === "reserve") {
        try {
          if (req.ticket !== undefined) {
            state.validate(req.token, req.ticket);
            reply({ ok: true, validated: true });
          } else reply({ ok: true, ticket: state.reserve(req.token, req.initial) });
        } catch (e) {
          reply({ ok: false, error: e.message, current: e.current });
        }
        return;
      }
      if (req?.op === "status") {
        const p = state.policy;
        reply({
          ok: true,
          mode: p.mode,
          hosts: [...p.allowHosts],
          digest: p.digest,
          fence: state.fence,
          connections: state.connections,
        });
        return;
      }
      if (req?.op === "report") {
        if (typeof req.tag !== "string" || !TAG_RE.test(req.tag)) {
          reply({ ok: false, error: "The report request carries no valid tag." });
          return;
        }
        reply({
          ok: true,
          ...state.report(req.tag),
          ...(state.isStopped(req.tag) && { stopped: true }),
        });
        return;
      }
      if (req?.op === "stop") {
        try {
          const live =
            Array.isArray(req.tags) && req.tags.length <= 1000
              ? req.tags.filter(
                  (t) =>
                    typeof t === "string" && TAG_RE.test(t) && !state.isStopped(t) && state.live(t),
                )
              : [];
          reply({ ok: true, stopped: state.stop(req.tags), ...(live.length && { live }) });
        } catch (e) {
          reply({ ok: false, error: String(e?.message ?? e) });
        }
        return;
      }
      if (req?.op !== "apply") {
        reply({ ok: false, error: "Unknown control operation." });
        return;
      }
      try {
        reply({
          ok: true,
          ...(await state.apply(
            req.token,
            req.config,
            req.privateHosts,
            req.tag ?? null,
            req.ticket,
          )),
        });
      } catch (e) {
        reply({ ok: false, error: String(e?.message ?? e), current: e?.current });
      }
    };
    sock.on("data", (chunk) => {
      if (done) return;
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        done = true;
        void handle(buf.slice(0, nl));
      } else if (buf.length > CONTROL_MAX_BYTES) {
        done = true;
        reply({ ok: false, error: "The control request is too long." });
      }
    });
  });
}

/**
 * Sends one control request to the socket at `path` and resolves with the parsed reply.
 * @param {string} path
 * @param {unknown} request
 */
export function controlRequest(path, request) {
  return new Promise((resolve, reject) => {
    const s = connect(path);
    let buf = "";
    const deadline = AbortSignal.timeout(CONTROL_DEADLINE_MS);
    const onDeadline = () => s.destroy(new Error("The egress proxy control request timed out."));
    deadline.addEventListener("abort", onDeadline, { once: true });
    s.setEncoding("utf8");
    s.on("data", (c) => {
      buf += c;
    });
    s.on("error", (e) => {
      deadline.removeEventListener("abort", onDeadline);
      reject(e);
    });
    s.on("end", () => {
      deadline.removeEventListener("abort", onDeadline);
      try {
        resolve(JSON.parse(buf));
      } catch {
        reject(new Error("The egress proxy sent no valid control reply."));
      }
    });
    s.write(`${JSON.stringify(request)}\n`);
  });
}

/** Reads one line from a stream (at most CONTROL_MAX_BYTES). */
function readLine(stream) {
  return new Promise((resolve, reject) => {
    let buf = "";
    stream.setEncoding("utf8");
    const onData = (c) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl >= 0 || buf.length > CONTROL_MAX_BYTES) {
        stream.off("data", onData);
        stream.pause();
        if (nl < 0) reject(new Error("The control input is too long."));
        else resolve(buf.slice(0, nl));
      }
    };
    stream.on("data", onData);
    stream.once("end", () => resolve(buf));
    stream.once("error", reject);
  });
}

/**
 * The control client (`node proxy.mjs control apply|status|report`): `apply` reads
 * `{ config, privateHosts, tag }`, `report` `{ tag }` as one JSON line on stdin. Prints the reply as
 * one JSON line; exit code 0 only when the proxy answered ok.
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 */
async function controlMain(args, env) {
  const path = env.CONTROL_SOCKET || DEFAULT_CONTROL_SOCKET;
  const op = args[0];
  try {
    if (op !== "reserve" && op !== "apply" && op !== "status" && op !== "report" && op !== "stop") {
      throw new Error("usage: control apply|status|report");
    }
    const request = op === "status" ? { op } : { op, ...JSON.parse(await readLine(process.stdin)) };
    const reply = await controlRequest(path, request);
    process.stdout.write(`${JSON.stringify(reply)}\n`);
    process.exitCode = reply?.ok === true ? 0 : 1;
  } catch (e) {
    process.stderr.write(`egress control failed: ${e?.message ?? e}\n`);
    process.exitCode = 1;
  }
  process.stdin.destroy();
}

const DEFAULT_CONTROL_SOCKET = "/run/egress/control.sock";
const DEFAULT_TAGS_DIR = "/config/tags";
const DEFAULT_EXIT_DIR = "/bg";

/**
 * Decide which IPs may be connected to: host check for the public network and the private hosts ->
 * resolve -> every address judged. Returns every checked address (in resolution order).
 * `privateHosts` (parsed entries) and `port` decide whether a private address is admitted;
 * `onAsk(host)` is called for a private host that was refused, `onAccess(host)` for one admitted.
 * @param {{ mode?: "open-public" | "allowlist"; allowHosts: string[]; testHosts: Record<string, string>; lookup: (h: string) => Promise<{ address: string }[]>; denied?: BlockList; encryptedDns?: { resolve(name: string): Promise<string[]> }; privateHosts?: readonly { host: string; port: number | null }[]; port?: number; onAsk?: (host: string) => void; onAccess?: (host: string) => void }} opts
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
  if (isIP(h) !== 0) {
    const cls = addressClass(h, opts.denied);
    if (cls === "public") {
      if (mode === "open-public") return [h];
      throw new Refused(
        403,
        `Outbound access to ${h} is blocked by the sandbox egress allowlist. Allowed hosts: ${opts.allowHosts.join(", ") || "(none)"}. An org admin can add it to the org's allowlist.`,
        REFUSAL_REASONS.offList,
      );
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
  // A name must have the shape of a public DNS name (pinned test names and listed private hosts,
  // which may be a single label or an internal domain, excepted).
  if (pinned === undefined && !listed) {
    const err = publicNameError(h);
    if (err !== null) {
      // a single label or an internal domain may name a private host: a person can allow it
      if (parsePrivateHost(h) !== null && !METADATA_HOST_NAMES.includes(h)) opts.onAsk?.(h);
      throw new Refused(
        403,
        `Outbound access to ${h} is blocked: ${err}.`,
        REFUSAL_REASONS.malformed,
      );
    }
  }
  const publicOk = mode === "open-public" || hostAllowed(h, opts.allowHosts);
  if (!listed && !publicOk) {
    throw new Refused(
      403,
      `Outbound access to ${h} is blocked by the sandbox egress allowlist. Allowed hosts: ${opts.allowHosts.join(", ") || "(none)"}. An org admin can add it to the org's allowlist.`,
      REFUSAL_REASONS.offList,
    );
  }
  if (pinned !== undefined) return [pinned];
  let addrs;
  try {
    addrs = await opts.lookup(h);
  } catch {
    throw new Refused(502, `Cannot resolve ${h}.`);
  }
  if (addrs.length === 0) throw new Refused(502, `Cannot resolve ${h}.`);
  // A fake-IP resolver's answer is never dialled: the name is resolved again through encrypted
  // DNS, and only that answer counts (judged like any resolved address below).
  if (addrs.some((a) => isFakeIp(a.address))) {
    let real;
    try {
      if (!opts.encryptedDns) throw new Error("no encrypted DNS");
      real = await opts.encryptedDns.resolve(h);
    } catch {
      throw new Refused(403, FAKE_IP_REFUSAL, REFUSAL_REASONS.fakeIp);
    }
    if (real.length === 0) throw new Refused(502, `Cannot resolve ${h}.`);
    addrs = real.map((address) => ({ address }));
  }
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
  if (classes.includes("public") && !publicOk) {
    throw new Refused(
      403,
      `Outbound access to ${h} is blocked by the sandbox egress allowlist. Allowed hosts: ${opts.allowHosts.join(", ") || "(none)"}. An org admin can add it to the org's allowlist.`,
      REFUSAL_REASONS.offList,
    );
  }
  return addrs.map((a) => a.address);
}

// ---- fake-IP resolvers: encrypted DNS --------------------------------------------------------

/**
 * The SDK's `SANDBOX_FAKE_IP_DNS` (plugin-sdk `network-classes.ts`), copied because this container
 * carries no SDK; `test/egress-proxy-classes.test.ts` keeps it equal. A router or local proxy in
 * fake-IP mode (OpenClash and the like) answers every name with an address in `fakeIpCidr`, which
 * is closed (reserved): such an answer is the signal to re-resolve the name through DNS-over-HTTPS
 * (RFC 8484, GET, wire format) at these IP-literal endpoints, TLS verified against the endpoint's IP
 * SAN, so no DNS is needed to reach them.
 */
// capybara:allow-module-state read-only constant (egress proxy container, not the kernel)
export const FAKE_IP_DNS = Object.freeze({
  fakeIpCidr: "198.18.0.0/15",
  endpoints: Object.freeze([
    "https://1.1.1.1/dns-query",
    "https://1.0.0.1/dns-query",
    "https://8.8.8.8/dns-query",
    "https://8.8.4.4/dns-query",
  ]),
  timeoutMs: 5000,
  cacheTtlCapSeconds: 300,
  cacheMaxNames: 256,
});

/** The refusal when the resolver gave a fake IP and encrypted DNS did not answer. */
export const FAKE_IP_REFUSAL =
  "The network's DNS resolver answers with fake IPs (198.18.0.0/15, a fake-IP resolver such as a router's proxy) and encrypted DNS did not answer; the fake address is never dialled.";

// capybara:allow-module-state address table built once at start, read-only (proxy container)
const fakeIpRange = new BlockList();
{
  const [address, prefix] = FAKE_IP_DNS.fakeIpCidr.split("/");
  fakeIpRange.addSubnet(address, Number(prefix), "ipv4");
}

/** Whether a resolved address is a fake-IP resolver's answer (IPv4, or IPv4-mapped IPv6). */
export function isFakeIp(address) {
  const ip = String(address).split("%")[0];
  if (isIP(ip) === 4) return fakeIpRange.check(ip, "ipv4");
  const g = isIP(ip) === 6 ? v6Groups(ip) : null;
  if (g === null || !g.slice(0, 5).every((x) => x === 0) || g[5] !== 0xffff) return false;
  return fakeIpRange.check(v4Of(g[6], g[7]), "ipv4");
}

/**
 * A recursive DNS query in wire format (ID 0, as RFC 8484 recommends) for `name` and `qtype`
 * (1 = A, 28 = AAAA).
 * @param {string} name
 * @param {1 | 28} qtype
 */
export function dnsQuery(name, qtype) {
  const parts = [Buffer.from([0, 0, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0])];
  for (const label of name.replace(/\.$/, "").toLowerCase().split(".")) {
    const data = Buffer.from(label, "ascii");
    if (data.byteLength === 0 || data.byteLength > 63) throw new Error("Not a DNS name.");
    parts.push(Buffer.from([data.byteLength]), data);
  }
  parts.push(Buffer.from([0, 0, qtype, 0, 1]));
  return Buffer.concat(parts);
}

function skipName(data, at) {
  for (;;) {
    const length = data[at];
    if (length === undefined) throw new Error("Malformed DNS message.");
    if (length === 0) return at + 1;
    if ((length & 0xc0) === 0xc0) return at + 2;
    at += 1 + length;
  }
}

/**
 * The `qtype` records (class IN) of a DNS response and their smallest TTL (null without records).
 * An error response (other than a missing name) or a malformed message throws.
 * @param {Uint8Array} raw
 * @param {1 | 28} qtype
 */
export function dnsAnswers(raw, qtype) {
  const data = Buffer.from(raw);
  if (data.byteLength < 12) throw new Error("Malformed DNS message.");
  const flags = data.readUInt16BE(2);
  if ((flags & 0x8000) === 0 || ![0, 3].includes(flags & 0xf)) {
    throw new Error("DNS error response.");
  }
  const questions = data.readUInt16BE(4);
  const answers = data.readUInt16BE(6);
  let at = 12;
  for (let i = 0; i < questions; i++) at = skipName(data, at) + 4;
  const addresses = [];
  let ttl = null;
  for (let i = 0; i < answers; i++) {
    at = skipName(data, at);
    if (at + 10 > data.byteLength) throw new Error("Malformed DNS message.");
    const type = data.readUInt16BE(at);
    const cls = data.readUInt16BE(at + 2);
    const recordTtl = data.readUInt32BE(at + 4);
    const length = data.readUInt16BE(at + 8);
    at += 10;
    if (at + length > data.byteLength) throw new Error("Truncated DNS answer.");
    const record = data.subarray(at, at + length);
    at += length;
    if (cls !== 1 || type !== qtype || length !== (qtype === 1 ? 4 : 16)) continue;
    addresses.push(
      qtype === 1
        ? [...record].join(".")
        : Array.from({ length: 8 }, (_, g) => record.readUInt16BE(g * 2).toString(16)).join(":"),
    );
    ttl = ttl === null ? recordTtl : Math.min(ttl, recordTtl);
  }
  return { addresses: addresses.map(canonicalIp), ttl };
}

/** An address in Node's canonical text form (compressed IPv6). */
function canonicalIp(ip) {
  if (isIP(ip) !== 6) return ip;
  return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
}

/** One DoH GET over HTTPS; `ca` replaces the trust store (tests). */
function dohFetch(url, query, timeoutMs, ca) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    target.searchParams.set("dns", Buffer.from(query).toString("base64url"));
    const req = httpsRequest(
      target,
      {
        method: "GET",
        headers: { accept: "application/dns-message" },
        timeout: timeoutMs,
        // one deadline for the whole exchange (connect, TLS, response)
        signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
        ...(ca !== undefined && { ca }),
      },
      (res) => {
        const parts = [];
        let size = 0;
        res.on("data", (c) => {
          size += c.byteLength;
          if (size > 65_536) req.destroy(new Error("DoH answer too large."));
          else parts.push(c);
        });
        res.on("end", () =>
          res.statusCode === 200
            ? resolve(Buffer.concat(parts))
            : reject(new Error(`DoH answered ${res.statusCode}.`)),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("DoH timed out.")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * Encrypted DNS for fake-IP networks ({@link FAKE_IP_DNS}): the endpoints in order, one deadline
 * per name covering A and AAAA at every endpoint, each endpoint getting an equal share of the time
 * left (its two queries share it). An answer is cached only when both queries succeeded at one
 * endpoint, for its smallest TTL capped at `cacheTtlCapSeconds`, for at most `cacheMaxNames` names
 * (the oldest goes first). `resolve` rejects with {@link FAKE_IP_REFUSAL} when no endpoint answers.
 * `endpoints`, `ca`, `fetch` and `clock` (milliseconds) are test seams.
 * @param {{ endpoints?: readonly string[]; ca?: string | Buffer; fetch?: (url: string, query: Uint8Array, timeoutMs: number) => Promise<Uint8Array>; clock?: () => number }} [seams]
 */
export function createEncryptedDns(seams = {}) {
  const endpoints = [...(seams.endpoints ?? FAKE_IP_DNS.endpoints)];
  const fetchDns = seams.fetch ?? ((url, query, ms) => dohFetch(url, query, ms, seams.ca));
  const clock = seams.clock ?? Date.now;
  /** name -> { expires, addresses }, in insertion order (the oldest first). */
  const cache = new Map();
  return {
    cacheSize: () => cache.size,
    /** @param {string} name */
    async resolve(name) {
      const key = name.toLowerCase().replace(/\.$/, "");
      const hit = cache.get(key);
      if (hit && hit.expires > clock()) return [...hit.addresses];
      const end = clock() + FAKE_IP_DNS.timeoutMs;
      for (let i = 0; i < endpoints.length; i++) {
        const shareEnd = clock() + (end - clock()) / (endpoints.length - i);
        try {
          const addresses = [];
          let ttl = FAKE_IP_DNS.cacheTtlCapSeconds;
          for (const qtype of [1, 28]) {
            const left = shareEnd - clock();
            if (left <= 0) throw new Error("The endpoint's share of the deadline ran out.");
            const answer = dnsAnswers(
              await fetchDns(endpoints[i], dnsQuery(key, qtype), left),
              qtype,
            );
            addresses.push(...answer.addresses);
            if (answer.ttl !== null) ttl = Math.min(ttl, answer.ttl);
          }
          cache.delete(key);
          while (cache.size >= FAKE_IP_DNS.cacheMaxNames) cache.delete(cache.keys().next().value);
          cache.set(key, { expires: clock() + ttl * 1000, addresses });
          return [...addresses];
        } catch {
          // the next endpoint, within what is left of the deadline
        }
      }
      throw new Error(FAKE_IP_REFUSAL);
    },
  };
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

// capybara:allow-module-state read-only constant table (egress proxy container, not the kernel)
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Drop hop-by-hop headers (including those listed in Connection). */
function forwardHeaders(headers) {
  const listed = String(headers.connection ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(k) && !listed.includes(k) && v !== undefined) out[k] = v;
  }
  return out;
}

/** `host:port` (also `[v6]:port`) -> [host, port]. */
function splitHostPort(s) {
  const m = String(s).match(/^\[?([^\]]*?)\]?:(\d{1,5})$/);
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? [m[1], port] : null;
}

/** Pipe two sockets both ways; either side failing or closing tears down the other. */
function splice(client, up) {
  up.on("error", () => client.destroy());
  client.on("error", () => up.destroy());
  client.on("close", () => up.destroy());
  up.on("close", () => client.destroy());
  up.pipe(client);
  client.pipe(up);
}

const defaultLookup = (h) => dnsLookup(h, { all: true, verbatim: true });
const defaultLog = (msg) => console.warn(msg);

/**
 * Shared options for both listeners: the state (`cfg.state`, shared with the other listener and the
 * control socket; else one of their own from `cfg`) and the resolver seams. `check(from)` is what
 * `resolveTarget` needs, with the rules in force at the moment of the call: `from.tag` is the
 * command the request belongs to (null: the instance), `from.port` the target port and
 * `from.entry` the admitted entry that a private admission marks.
 */
function proxyOptions(cfg) {
  const state = cfg.state ?? createEgressState(cfg);
  const base = {
    connect: cfg.connect ?? connect,
    testHosts: state.testHosts,
    lookup: cfg.lookup ?? defaultLookup,
    encryptedDns: cfg.encryptedDns ?? createEncryptedDns(),
    log: cfg.log ?? defaultLog,
  };
  return {
    ...base,
    state,
    check(from = {}) {
      const p = state.policy;
      const tag = from.tag ?? null;
      return {
        ...base,
        mode: p.mode,
        allowHosts: p.allowHosts,
        denied: p.denied,
        privateHosts: state.privateHostsOf(tag),
        port: from.port,
        onAsk: (h) => state.recordAsk(tag, h),
        onAccess: (h) => {
          state.recordAccess(tag, h);
          if (from.entry !== undefined) from.entry.private = true;
        },
      };
    },
  };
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

/** The refusal when the list changed while a connection was being opened. */
const CHANGED_REFUSAL = (h) =>
  `Outbound access to ${h} is blocked: the sandbox egress allowlist changed while connecting.`;
/** A refusal because the list changed while connecting: the host is off the list now. */
const changed = (h) => new Refused(403, CHANGED_REFUSAL(h), REFUSAL_REASONS.offList);

/** A host for logs: quoted, every non-printable-ASCII character escaped, so nothing can forge log lines. */
const q = (s) =>
  JSON.stringify(String(s)).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/** Concurrent connections each listener accepts. */
const MAX_CONNECTIONS = 512;

/**
 * Create the HTTP proxy server (not listening): absolute-URL HTTP forwarding, CONNECT tunnels and
 * GET /healthz. Both modes allow any port 1-65535.
 * @param {{ mode?: "open-public" | "allowlist"; allowHosts?: string[]; deniedCidrs?: string[]; testHosts?: Record<string, string>; lookup?: (h: string) => Promise<{ address: string }[]>; encryptedDns?: { resolve(name: string): Promise<string[]> }; log?: (msg: string) => void }} cfg
 */
export function createEgressProxy(cfg) {
  const opts = proxyOptions(cfg);
  /**
   * Answers a refusal: its reason (one of REFUSAL_REASONS) is the status phrase, which the device
   * sandbox's clients classify.
   */
  const refuse = (res, e, target) => {
    const status = e instanceof Refused ? e.status : 502;
    const msg = e instanceof Refused ? e.message : "Upstream connection failed.";
    const reason = e instanceof Refused ? e.reason : undefined;
    opts.log(`egress refused http ${q(target)}: ${msg}`);
    if (!res.headersSent) {
      const head = { "content-type": "text/plain", connection: "close" };
      if (reason !== undefined) res.writeHead(status, reason, head);
      else res.writeHead(status, head);
    }
    res.end(`${msg}\n`);
  };

  const server = createServer(async (req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
      return;
    }
    let url;
    try {
      url = new URL(req.url);
    } catch {
      refuse(
        res,
        new Refused(400, "This is an HTTP proxy: request an absolute http:// URL."),
        req.url,
      );
      return;
    }
    if (url.protocol !== "http:") {
      refuse(
        res,
        new Refused(400, "Only http:// URLs can be proxied; use CONNECT for https."),
        req.url,
      );
      return;
    }
    const port = url.port === "" ? 80 : Number(url.port);
    // registered before resolution: a list change closes it whatever stage it is in
    const tag = operationTag(req.headers["proxy-authorization"]);
    const entry = opts.state.admit(url.hostname, req.socket, res, { tag, port });
    let sock;
    try {
      const ips = await resolveTarget(url.hostname, opts.check({ tag, port, entry }));
      if (entry.revoked) throw changed(normalizeHost(url.hostname));
      sock = await connectAny(ips, port, undefined, opts.connect).catch(() => {
        throw new Refused(502, `Cannot connect to ${url.host}.`);
      });
    } catch (e) {
      refuse(res, e, url.host);
      return;
    }
    if (!opts.state.keep(entry, sock)) {
      sock.destroy();
      refuse(res, changed(normalizeHost(url.hostname)), url.host);
      return;
    }
    const headers = forwardHeaders(req.headers);
    headers.host = url.host;
    // One upstream connection per request (no pool, never reused for another host).
    headers.connection = "close";
    const up = httpRequest({
      createConnection: () => sock,
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers,
      setHost: false,
    });
    up.on("response", (r) => {
      res.writeHead(r.statusCode ?? 502, forwardHeaders(r.headers));
      r.pipe(res);
    });
    up.on("error", (e) => refuse(res, e, url.host));
    req.on("aborted", () => up.destroy());
    // the client went away (also after its request body was complete): drop the upstream too
    res.once("close", () => sock.destroy());
    req.pipe(up);
  });

  server.on("connect", async (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const hp = splitHostPort(req.url);
    /** A refusal: its reason (REFUSAL_REASONS) is the status phrase. */
    const fail = (status, msg, why) => {
      opts.log(`egress refused connect ${q(req.url)}: ${msg}`);
      const reason =
        why ?? (status === 403 ? "Forbidden" : status === 400 ? "Bad Request" : "Bad Gateway");
      socket.end(
        `HTTP/1.1 ${status} ${reason}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${msg}\n`,
      );
    };
    if (hp === null) {
      fail(400, "CONNECT needs host:port.");
      return;
    }
    const tag = operationTag(req.headers["proxy-authorization"]);
    const entry = opts.state.admit(hp[0], socket, socket, { tag, port: hp[1] });
    let ips;
    try {
      ips = await resolveTarget(hp[0], opts.check({ tag, port: hp[1], entry }));
    } catch (e) {
      if (e instanceof Refused) fail(e.status, e.message, e.reason);
      else fail(502, "Failed.");
      return;
    }
    if (entry.revoked) return;
    let up;
    try {
      up = await connectAny(ips, hp[1], undefined, opts.connect);
    } catch {
      fail(502, `Cannot connect to ${hp[0]}:${hp[1]}.`);
      return;
    }
    if (!opts.state.keep(entry, up)) {
      up.destroy();
      fail(403, CHANGED_REFUSAL(normalizeHost(hp[0])), REFUSAL_REASONS.offList);
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) up.write(head);
    splice(socket, up);
  });
  server.on("clientError", (_e, socket) => socket.destroy());
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}

// SOCKS5 reply codes (RFC 1928 section 6).
const SOCKS5_OK = 0x00;
const SOCKS5_FAILURE = 0x01;
const SOCKS5_NOT_ALLOWED = 0x02;
const SOCKS5_NET_UNREACHABLE = 0x03;
const SOCKS5_HOST_UNREACHABLE = 0x04;
const SOCKS5_CONN_REFUSED = 0x05;
const SOCKS5_TTL_EXPIRED = 0x06;
const SOCKS5_CMD_UNSUPPORTED = 0x07;
const SOCKS5_ATYP_UNSUPPORTED = 0x08;

/** Handshake must finish within this time and this many bytes. */
const SOCKS_HANDSHAKE_MS = 30_000;
const SOCKS_HANDSHAKE_MAX = 1024;

/** Map a connect error to a SOCKS5 reply code. */
function socks5ConnectCode(e) {
  switch (e?.code) {
    case "ECONNREFUSED":
      return SOCKS5_CONN_REFUSED;
    case "ENETUNREACH":
      return SOCKS5_NET_UNREACHABLE;
    case "EHOSTUNREACH":
      return SOCKS5_HOST_UNREACHABLE;
    case "ETIMEDOUT":
      return SOCKS5_TTL_EXPIRED;
    default:
      return SOCKS5_FAILURE;
  }
}

/**
 * Parse the buffered SOCKS handshake. Returns { need: true } while more bytes are needed, or a
 * parsed step. Only the parts that can be judged from the bytes are decided here.
 */
function parseSocks(buf, stage) {
  if (buf.length < 1) return { need: true };
  if (stage === "greeting") {
    const ver = buf[0];
    if (ver === 5) {
      if (buf.length < 2) return { need: true };
      const n = buf[1];
      if (buf.length < 2 + n) return { need: true };
      return { kind: "greeting5", methods: [...buf.subarray(2, 2 + n)], used: 2 + n };
    }
    if (ver === 4) {
      // VER CMD DSTPORT(2) DSTIP(4) USERID\0 [HOST\0 for SOCKS4a]
      if (buf.length < 9) return { need: true };
      const userEnd = buf.indexOf(0, 8);
      if (userEnd < 0) return { need: true };
      const cmd = buf[1];
      const port = buf.readUInt16BE(2);
      const ip = buf.subarray(4, 8);
      const is4a = ip[0] === 0 && ip[1] === 0 && ip[2] === 0 && ip[3] !== 0;
      if (!is4a) {
        return { kind: "request4", cmd, port, host: [...ip].join("."), used: userEnd + 1 };
      }
      const hostEnd = buf.indexOf(0, userEnd + 1);
      if (hostEnd < 0) return { need: true };
      const host = buf.subarray(userEnd + 1, hostEnd).toString("latin1");
      return { kind: "request4", cmd, port, host, used: hostEnd + 1 };
    }
    return { kind: "bad", reason: `unknown SOCKS version ${ver}` };
  }
  // stage === "request": VER CMD RSV ATYP DST.ADDR DST.PORT
  if (buf.length < 4) return { need: true };
  if (buf[0] !== 5) return { kind: "bad", reason: `bad SOCKS5 request version ${buf[0]}` };
  const cmd = buf[1];
  const atyp = buf[3];
  let host;
  let end;
  if (atyp === 0x01) {
    end = 4 + 4;
    if (buf.length < end + 2) return { need: true };
    host = [...buf.subarray(4, 8)].join(".");
  } else if (atyp === 0x04) {
    end = 4 + 16;
    if (buf.length < end + 2) return { need: true };
    const parts = [];
    for (let i = 4; i < 20; i += 2) parts.push(buf.readUInt16BE(i).toString(16));
    host = parts.join(":");
  } else if (atyp === 0x03) {
    if (buf.length < 5) return { need: true };
    const len = buf[4];
    end = 5 + len;
    if (buf.length < end + 2) return { need: true };
    host = buf.subarray(5, end).toString("latin1");
  } else {
    return { kind: "request5", cmd, atyp, used: buf.length };
  }
  return { kind: "request5", cmd, atyp, host, port: buf.readUInt16BE(end), used: end + 2 };
}

/**
 * Create the SOCKS listener (not listening): SOCKS5 with no authentication and CONNECT only, and
 * SOCKS4a CONNECT. Same host and resolved-address checks as the HTTP proxy for the mode; any port.
 * IP literals (SOCKS5 ATYP IPv4 / IPv6, plain SOCKS4) are only allowed in open-public mode, when
 * public.
 * @param {{ mode?: "open-public" | "allowlist"; allowHosts?: string[]; testHosts?: Record<string, string>; lookup?: (h: string) => Promise<{ address: string }[]>; encryptedDns?: { resolve(name: string): Promise<string[]> }; log?: (msg: string) => void }} cfg
 */
export function createSocksProxy(cfg) {
  const opts = proxyOptions(cfg);
  const handshakeMs = cfg.handshakeMs ?? SOCKS_HANDSHAKE_MS;
  // Half-open both ways: a client that shuts down its write side (nc on end of input) still gets
  // the rest of the response.
  const server = createNetServer({ allowHalfOpen: true }, (socket) => {
    let buf = Buffer.alloc(0);
    let stage = "greeting";
    let busy = false;
    // Absolute deadline: the handshake (and any refusal reply) must be over by then, or the
    // socket is destroyed. Removed only once a tunnel is up. Plugins use no timers.
    const deadline = AbortSignal.timeout(handshakeMs);
    const onDeadline = () => {
      if (!busy) opts.log("egress refused socks: handshake timed out");
      socket.destroy();
    };
    deadline.addEventListener("abort", onDeadline, { once: true });
    socket.once("close", () => deadline.removeEventListener("abort", onDeadline));
    socket.on("error", () => socket.destroy());
    // The client gave up during the handshake: nothing left to answer.
    socket.on("end", () => {
      if (!busy) socket.destroy();
    });

    const reply5 = (code) => {
      // BND.ADDR 0.0.0.0, BND.PORT 0: clients do not use them for CONNECT.
      return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
    };
    // After a refusal: stop parsing, send the reply and keep reading (discarding) until the client
    // closes, so unread input cannot turn the close into a reset that loses the reply.
    const finish = (bytes) => {
      busy = true;
      socket.end(bytes);
      socket.resume();
    };
    const refuse5 = (code, target, reason) => {
      opts.log(`egress refused socks5 ${q(target)}: ${reason}`);
      finish(reply5(code));
    };
    const refuse4 = (target, reason) => {
      opts.log(`egress refused socks4 ${q(target)}: ${reason}`);
      finish(Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0]));
    };

    /** Check, resolve and connect; then reply and splice. */
    const open = async (version, host, port, rest) => {
      busy = true;
      socket.pause();
      const target = `${host}:${port}`;
      const isLiteral = isIP(normalizeHost(host)) !== 0;
      const deny = (code, reason) =>
        version === 5 ? refuse5(code, target, reason) : refuse4(target, reason);
      if (port < 1 || port > 65535) {
        deny(SOCKS5_NOT_ALLOWED, `port ${port} is not allowed.`);
        return;
      }
      if (isLiteral && opts.state.policy.mode !== "open-public") {
        // a private literal the instance lists is admitted whatever the public network
        if (!privateAdmits(opts.state.privateHostsOf(null), host, port)) {
          deny(SOCKS5_NOT_ALLOWED, "IP address destinations are not allowed; send a host name.");
          return;
        }
      }
      const entry = opts.state.admit(host, socket, socket, { port });
      let ips;
      try {
        ips = await resolveTarget(host, opts.check({ port, entry }));
      } catch (e) {
        const status = e instanceof Refused ? e.status : 502;
        deny(status === 502 ? SOCKS5_HOST_UNREACHABLE : SOCKS5_NOT_ALLOWED, e.message);
        return;
      }
      if (entry.revoked) return;
      let up;
      try {
        up = await connectAny(ips, port, undefined, opts.connect);
      } catch (e) {
        deny(socks5ConnectCode(e), `Cannot connect to ${target}.`);
        return;
      }
      if (socket.destroyed) {
        up.destroy();
        return;
      }
      if (!opts.state.keep(entry, up)) {
        up.destroy();
        deny(SOCKS5_NOT_ALLOWED, changed(normalizeHost(host)).message);
        return;
      }
      deadline.removeEventListener("abort", onDeadline);
      socket.removeAllListeners("data");
      socket.write(version === 5 ? reply5(SOCKS5_OK) : Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
      if (rest.length > 0) up.write(rest);
      splice(socket, up);
      socket.resume();
    };

    const step = () => {
      while (!busy) {
        const p = parseSocks(buf, stage);
        if (p.need) {
          if (buf.length > SOCKS_HANDSHAKE_MAX) {
            opts.log("egress refused socks: handshake too long");
            socket.destroy();
          }
          return;
        }
        if (p.kind === "bad") {
          opts.log(`egress refused socks: ${p.reason}`);
          socket.destroy();
          return;
        }
        buf = buf.subarray(p.used);
        if (p.kind === "greeting5") {
          if (!p.methods.includes(0x00)) {
            opts.log("egress refused socks5: client offers no supported authentication method");
            finish(Buffer.from([5, 0xff]));
            return;
          }
          socket.write(Buffer.from([5, 0x00]));
          stage = "request";
          continue;
        }
        if (p.kind === "request4") {
          if (p.cmd !== 1) {
            refuse4(`${p.host}:${p.port}`, `SOCKS4 command ${p.cmd} is not supported.`);
            return;
          }
          void open(4, p.host, p.port, buf);
          return;
        }
        // request5
        if (p.atyp !== 0x01 && p.atyp !== 0x03 && p.atyp !== 0x04) {
          refuse5(SOCKS5_ATYP_UNSUPPORTED, "?", `address type ${p.atyp} is not supported.`);
          return;
        }
        if (p.cmd !== 1) {
          const name = p.cmd === 2 ? "BIND" : p.cmd === 3 ? "UDP ASSOCIATE" : `command ${p.cmd}`;
          refuse5(
            SOCKS5_CMD_UNSUPPORTED,
            `${p.host}:${p.port}`,
            `${name} is not supported; only CONNECT.`,
          );
          return;
        }
        void open(5, p.host, p.port, buf);
        return;
      }
    };

    socket.on("data", (chunk) => {
      // After a refusal (or while a target is being opened) input is discarded, never buffered.
      if (busy) return;
      buf = Buffer.concat([buf, chunk]);
      step();
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}

/**
 * Container entry: read the config and listen. MODE (default `allowlist`) and ALLOW_HOSTS (JSON
 * array, default empty) are the public network until the first apply: the default reaches nothing
 * public (fail closed); PORT (default 3128) for the HTTP proxy; SOCKS_PORT (default 1080) for the
 * SOCKS listener; DENIED_CIDRS (JSON array, default empty) for the deployment's extra denied
 * ranges; FENCE (default 0) for the initial generation lower bound;
 * CONTROL_SOCKET (default /run/egress/control.sock) for the control listener, which listens before
 * the proxy ports do; TAGS_DIR (default /config/tags, on the instance's config volume) for the
 * records of the commands that ran; EXIT_DIR (default /bg, the device's background records volume, read
 * only) for the exit codes of finished background commands. The rules themselves are kept in memory only: a restarted proxy
 * is closed again until the provider applies the rules of the next call. An invalid value throws
 * before listening.
 * @returns {{ http: import("node:http").Server; socks: import("node:net").Server; control: import("node:net").Server; state: ReturnType<typeof createEgressState> }}
 */
export function main(env = process.env) {
  const mode = env.MODE === undefined || env.MODE === "" ? "allowlist" : env.MODE;
  if (!MODES.includes(mode)) {
    throw new Error(`Unknown MODE ${JSON.stringify(mode)}; expected open-public or allowlist.`);
  }
  const allowHosts = mode === "open-public" ? [] : JSON.parse(env.ALLOW_HOSTS ?? "[]");
  const testHosts = JSON.parse(env.CAPYBARA_EGRESS_TEST_HOSTS ?? "{}");
  const testResolve = JSON.parse(env.CAPYBARA_EGRESS_TEST_RESOLVE ?? "{}");
  /** @param {string} h */
  const lookup = (h) =>
    Object.hasOwn(testResolve, h)
      ? Promise.resolve([{ address: String(testResolve[h]) }])
      : defaultLookup(h);
  const deniedCidrs = JSON.parse(env.DENIED_CIDRS ?? "[]");
  if (!Array.isArray(deniedCidrs)) {
    throw new Error("DENIED_CIDRS must be a JSON array of CIDR strings.");
  }
  deniedList(deniedCidrs);
  const rawFence = env.FENCE === undefined || env.FENCE === "" ? "0" : env.FENCE;
  const fence = /^(0|[1-9][0-9]*)$/.test(rawFence) ? Number(rawFence) : Number.NaN;
  if (!isFence(fence)) throw new Error("FENCE must be a non-negative safe integer.");
  const state = createEgressState({
    mode,
    allowHosts,
    deniedCidrs,
    fence,
    testHosts,
    tagsDir: env.TAGS_DIR || DEFAULT_TAGS_DIR,
    exitDir: env.EXIT_DIR || DEFAULT_EXIT_DIR,
  });
  // Drop connections even when no caller polls status. Admission also checks
  // the exit marker synchronously, including during the notification gap.
  const exitDir = env.EXIT_DIR || DEFAULT_EXIT_DIR;
  if (existsSync(exitDir)) {
    const watcher = watch(exitDir, (_, file) => {
      if (file?.endsWith(".exit")) state.retire(file.slice(0, -5));
    });
    watcher.unref();
  }
  const port = Number(env.PORT ?? 3128);
  const socksPort = Number(env.SOCKS_PORT ?? 1080);
  const http = createEgressProxy({ state, lookup });
  const socks = createSocksProxy({ state, lookup });
  const control = createControlServer(state);
  const controlPath = env.CONTROL_SOCKET || DEFAULT_CONTROL_SOCKET;
  let portsStarted = false;
  const listenPorts = () => {
    if (portsStarted) return;
    portsStarted = true;
    const hosts = mode === "open-public" ? "any public host" : allowHosts.join(", ") || "(none)";
    http.listen(port, () => {
      console.log(
        `egress proxy (${mode}) listening on ${port}; allow: ${hosts}; extra denied: ${deniedCidrs.join(", ") || "(none)"}`,
      );
    });
    socks.listen(socksPort, () => {
      console.log(`egress SOCKS proxy (${mode}) listening on ${socksPort}`);
    });
  };
  // Without its tmpfs the control cannot listen: the proxy then runs without it, stays at the rules
  // it started with (closed by default) and the provider's applies fail.
  control.on("error", (e) => {
    console.warn(`egress control socket unavailable (${e.message}); rules cannot be applied`);
    listenPorts();
  });
  try {
    rmSync(controlPath, { force: true });
  } catch {
    // a read-only location: listen reports it
  }
  control.listen(controlPath, () => {
    // only this container's user reaches it (the directory is 0700 as well)
    chmodSync(controlPath, 0o600);
    listenPorts();
  });
  const stop = () => {
    control.close();
    socks.close();
    http.close(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  return { http, socks, control, state };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv[2] === "control") void controlMain(process.argv.slice(3), process.env);
  else main();
}
