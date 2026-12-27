// Fake-IP detection and DNS-over-HTTPS (RFC 8484) encrypted DNS fallback.
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { v4Of, v6Groups } from "./address.mjs";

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

/** An address in Node's canonical text form (compressed IPv6). */
function canonicalIp(ip) {
  if (isIP(ip) !== 6) return ip;
  return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
}

function formatDnsRecord(record, qtype) {
  if (qtype === 1) return [...record].join(".");
  return Array.from({ length: 8 }, (_, g) => record.readUInt16BE(g * 2).toString(16)).join(":");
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
  const expectedLength = qtype === 1 ? 4 : 16;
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
    if (cls !== 1 || type !== qtype || length !== expectedLength) continue;
    addresses.push(formatDnsRecord(record, qtype));
    ttl = ttl === null ? recordTtl : Math.min(ttl, recordTtl);
  }
  return { addresses: addresses.map(canonicalIp), ttl };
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

async function resolveAtEndpoint(endpoint, key, shareEnd, fetchDns, clock) {
  const addresses = [];
  let ttl = FAKE_IP_DNS.cacheTtlCapSeconds;
  for (const qtype of [1, 28]) {
    const left = shareEnd - clock();
    if (left <= 0) throw new Error("The endpoint's share of the deadline ran out.");
    const answer = dnsAnswers(await fetchDns(endpoint, dnsQuery(key, qtype), left), qtype);
    addresses.push(...answer.addresses);
    if (answer.ttl !== null) ttl = Math.min(ttl, answer.ttl);
  }
  return { addresses, ttl };
}

function storeDnsCache(cache, key, expires, addresses) {
  cache.delete(key);
  while (cache.size >= FAKE_IP_DNS.cacheMaxNames) cache.delete(cache.keys().next().value);
  cache.set(key, { expires, addresses });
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
          const { addresses, ttl } = await resolveAtEndpoint(
            endpoints[i],
            key,
            shareEnd,
            fetchDns,
            clock,
          );
          storeDnsCache(cache, key, clock() + ttl * 1000, addresses);
          return [...addresses];
        } catch {
          // the next endpoint, within what is left of the deadline
        }
      }
      throw new Error(FAKE_IP_REFUSAL);
    },
  };
}
