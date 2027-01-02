// Short-lived Codex app-server launch and probe helpers.

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { vendorFailure } from "../failure.js";
import type { ChoiceOption, UsageReport } from "../protocol.js";
import { errorText, LaunchError } from "./base.js";
import { codexCapabilities, codexLogin, codexUsageReport } from "./codex-capabilities.js";
import {
  type Env,
  JsonRpcPeer,
  killTree,
  ProcessExited,
  RpcError,
  spawnAgent,
  spawned,
} from "./process.js";

const CLIENT_INFO = { name: "capybara-local-agents", title: "Capybara", version: "1" };

type Json = Record<string, unknown>;

/** Starts `codex app-server` and initializes it. */
export async function openAppServer(
  file: string,
  opts: { cwd: string; env: Env },
  handlers: Omit<ConstructorParameters<typeof JsonRpcPeer>[1], "jsonrpc">,
  timeoutMs: number,
  onSpawn?: (proc: ChildProcessWithoutNullStreams) => void,
): Promise<{ proc: ChildProcessWithoutNullStreams; peer: JsonRpcPeer }> {
  const proc = spawnAgent(file, ["app-server"], opts, onSpawn);
  try {
    await spawned(proc);
  } catch (e) {
    throw new LaunchError(
      `Codex could not start: ${errorText(e)}`,
      (e as NodeJS.ErrnoException).code === "ENOENT" ? "not_installed" : "start_failed",
    );
  }
  const peer = new JsonRpcPeer(proc, { jsonrpc: false, ...handlers });
  try {
    await peer.request("initialize", { clientInfo: CLIENT_INFO, capabilities: null }, timeoutMs);
  } catch (e) {
    await killTree(proc, 1000);
    if (e instanceof RpcError || e instanceof ProcessExited)
      throw vendorFailure(
        e.message,
        e instanceof ProcessExited ? "process_exited" : "start_failed",
      );
    throw new Error(`Codex did not start its app server: ${errorText(e)}`);
  }
  peer.notify("initialized");
  return { proc, peer };
}

/** Runs `fn` against a short-lived app server (no thread, no model call). */
async function withAppServer<T>(
  file: string,
  opts: { env: Env; cwd: string; timeoutMs: number },
  fn: (peer: JsonRpcPeer) => Promise<T>,
): Promise<T> {
  const { proc, peer } = await openAppServer(
    file,
    { cwd: opts.cwd, env: opts.env },
    {
      onNotification: () => undefined,
      onRequest: (id, method, _params, peer) =>
        peer.respondError(id, -32601, `Capybara does not handle ${method}.`),
      onClose: () => undefined,
    },
    opts.timeoutMs,
  );
  try {
    return await fn(peer);
  } finally {
    proc.stdin.end();
    await killTree(proc, 1000);
  }
}

/** Codex's login, models and effort levels. */
export async function codexProbe(
  file: string,
  opts: { env: Env; cwd: string; timeoutMs: number },
): Promise<{ loggedIn: boolean | null; models: ChoiceOption[]; efforts: string[] }> {
  return withAppServer(file, opts, (peer) => codexCapabilities(peer, opts.timeoutMs, true));
}

export { codexUsageReport };

/** Codex's usage limits, read from a short-lived app server. */
export async function codexUsage(
  file: string,
  opts: { env: Env; cwd: string; timeoutMs: number },
): Promise<UsageReport> {
  return withAppServer(file, opts, async (peer) => {
    const account = await peer.request<Json>("account/read", {}, opts.timeoutMs);
    if (codexLogin(account) === false)
      return {
        unsupported: true,
        reason: "Codex is not logged in. Run `codex login` on this computer.",
      };
    try {
      return codexUsageReport(
        account,
        await peer.request<Json>("account/rateLimits/read", undefined, opts.timeoutMs),
      );
    } catch (e) {
      return { unsupported: true, reason: `Codex reported no usage limits: ${errorText(e)}` };
    }
  });
}
