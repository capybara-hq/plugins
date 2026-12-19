import { isIP } from "node:net";

const stripBrackets = (h: string) => h.replace(/^\[(.*)\]$/, "$1");

/** `::ffff:a.b.c.d` (or its hex form) as the IPv4 address it connects to, else undefined. */
function mappedIPv4(v6: string): string | undefined {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(v6);
  if (dotted?.[1] !== undefined) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(v6);
  if (hex?.[1] === undefined || hex[2] === undefined) return undefined;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/**
 * The host as the device's sandbox proxy canonicalizes it (sandbox-runtime `canonicalizeHost`):
 * WHATWG URL parsing (case, `127.1` and other inet_aton forms, IPv6 compression), an IPv4-mapped
 * IPv6 literal spelled as its IPv4 address, one trailing dot removed. Undefined when unparsable.
 */
export function canonicalHost(host: string): string | undefined {
  try {
    const bare = stripBrackets(host);
    const bracketed = isIP(bare) === 6 ? `[${bare}]` : bare;
    const out = stripBrackets(new URL(`http://${bracketed}/`).hostname);
    return isIP(out) === 6 ? (mappedIPv4(out) ?? out) : out.replace(/\.$/, "");
  } catch {
    return undefined;
  }
}

/**
 * The loopback grant host (`127.0.0.1`, `[::1]` or `localhost`) a URL host reaches through the
 * proxy's carve-out, or undefined for any other host: `localhost.`, `LOCALHOST`, `127.1`,
 * `[::ffff:127.0.0.1]` are all checked as the grant host they canonicalize to.
 */
export function loopbackGrantHostOf(host: string): string | undefined {
  const c = canonicalHost(host)?.toLowerCase();
  if (c === "127.0.0.1" || c === "localhost") return c;
  if (c === "::1") return "[::1]";
  return undefined;
}
