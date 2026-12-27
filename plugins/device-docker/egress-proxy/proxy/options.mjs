// Shared listener options, socket splicing, and connection limits for HTTP and SOCKS listeners.
import { connect } from "node:net";
import { createEncryptedDns } from "./dns.mjs";
import { defaultLog, defaultLookup } from "./resolve.mjs";
import { createEgressState } from "./state.mjs";

/** Concurrent connections each listener accepts. */
export const MAX_CONNECTIONS = 512;

/** Pipe two sockets both ways; either side failing or closing tears down the other. */
export function splice(client, up) {
  up.on("error", () => client.destroy());
  client.on("error", () => up.destroy());
  client.on("close", () => up.destroy());
  up.on("close", () => client.destroy());
  up.pipe(client);
  client.pipe(up);
}

/**
 * Shared options for both listeners: the state (`cfg.state`, shared with the other listener and the
 * control socket; else one of their own from `cfg`) and the resolver seams. `check(from)` is what
 * `resolveTarget` needs, with the rules in force at the moment of the call: `from.tag` is the
 * command the request belongs to (null: the instance), `from.port` the target port and
 * `from.entry` the admitted entry that a private admission marks.
 */
export function proxyOptions(cfg) {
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
