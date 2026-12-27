// Container entry point: reads environment configuration, starts control/HTTP/SOCKS listeners.
import { chmodSync, existsSync, rmSync, watch } from "node:fs";
import { deniedList } from "./address.mjs";
import { createControlServer, DEFAULT_CONTROL_SOCKET } from "./control.mjs";
import { createEgressProxy } from "./http-proxy.mjs";
import { defaultLookup } from "./resolve.mjs";
import { isFence, MODES } from "./rules.mjs";
import { createSocksProxy } from "./socks-proxy.mjs";
import { createEgressState } from "./state.mjs";

const DEFAULT_TAGS_DIR = "/config/tags";
const DEFAULT_EXIT_DIR = "/bg";

function parseMainEnv(env) {
  const mode = env.MODE === undefined || env.MODE === "" ? "allowlist" : env.MODE;
  if (!MODES.includes(mode)) {
    throw new Error(`Unknown MODE ${JSON.stringify(mode)}; expected open-public or allowlist.`);
  }
  const allowHosts = mode === "open-public" ? [] : JSON.parse(env.ALLOW_HOSTS ?? "[]");
  const testHosts = JSON.parse(env.CAPYBARA_EGRESS_TEST_HOSTS ?? "{}");
  const testResolve = JSON.parse(env.CAPYBARA_EGRESS_TEST_RESOLVE ?? "{}");
  const deniedCidrs = JSON.parse(env.DENIED_CIDRS ?? "[]");
  if (!Array.isArray(deniedCidrs)) {
    throw new Error("DENIED_CIDRS must be a JSON array of CIDR strings.");
  }
  deniedList(deniedCidrs);
  const rawFence = env.FENCE === undefined || env.FENCE === "" ? "0" : env.FENCE;
  const fence = /^(0|[1-9][0-9]*)$/.test(rawFence) ? Number(rawFence) : Number.NaN;
  if (!isFence(fence)) throw new Error("FENCE must be a non-negative safe integer.");
  return {
    mode,
    allowHosts,
    testHosts,
    testResolve,
    deniedCidrs,
    fence,
    tagsDir: env.TAGS_DIR || DEFAULT_TAGS_DIR,
    exitDir: env.EXIT_DIR || DEFAULT_EXIT_DIR,
    controlPath: env.CONTROL_SOCKET || DEFAULT_CONTROL_SOCKET,
    port: Number(env.PORT ?? 3128),
    socksPort: Number(env.SOCKS_PORT ?? 1080),
  };
}

function startExitWatcher(exitDir, state) {
  // Drop connections even when no caller polls status. Admission also checks
  // the exit marker synchronously, including during the notification gap.
  if (!existsSync(exitDir)) return;
  const watcher = watch(exitDir, (_, file) => {
    if (file?.endsWith(".exit")) state.retire(file.slice(0, -5));
  });
  watcher.unref();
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
  const cfg = parseMainEnv(env);
  /** @param {string} h */
  const lookup = (h) =>
    Object.hasOwn(cfg.testResolve, h)
      ? Promise.resolve([{ address: String(cfg.testResolve[h]) }])
      : defaultLookup(h);
  const state = createEgressState({
    mode: cfg.mode,
    allowHosts: cfg.allowHosts,
    deniedCidrs: cfg.deniedCidrs,
    fence: cfg.fence,
    testHosts: cfg.testHosts,
    tagsDir: cfg.tagsDir,
    exitDir: cfg.exitDir,
  });
  startExitWatcher(cfg.exitDir, state);
  const http = createEgressProxy({ state, lookup });
  const socks = createSocksProxy({ state, lookup });
  const control = createControlServer(state);
  let portsStarted = false;
  const listenPorts = () => {
    if (portsStarted) return;
    portsStarted = true;
    const hosts =
      cfg.mode === "open-public" ? "any public host" : cfg.allowHosts.join(", ") || "(none)";
    http.listen(cfg.port, () => {
      console.log(
        `egress proxy (${cfg.mode}) listening on ${cfg.port}; allow: ${hosts}; extra denied: ${cfg.deniedCidrs.join(", ") || "(none)"}`,
      );
    });
    socks.listen(cfg.socksPort, () => {
      console.log(`egress SOCKS proxy (${cfg.mode}) listening on ${cfg.socksPort}`);
    });
  };
  // Without its tmpfs the control cannot listen: the proxy then runs without it, stays at the rules
  // it started with (closed by default) and the provider's applies fail.
  control.on("error", (e) => {
    console.warn(`egress control socket unavailable (${e.message}); rules cannot be applied`);
    listenPorts();
  });
  try {
    rmSync(cfg.controlPath, { force: true });
  } catch {
    // a read-only location: listen reports it
  }
  control.listen(cfg.controlPath, () => {
    // only this container's user reaches it (the directory is 0700 as well)
    chmodSync(cfg.controlPath, 0o600);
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
