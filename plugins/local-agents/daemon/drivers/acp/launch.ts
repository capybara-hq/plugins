// ACP launch preflight checks, JSON-RPC initialize handshake, and session open/resume.

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { ExternalNoticeCode, LocalAgentModeSpec } from "@capybara-hq/plugin-sdk";
import type { AcpDescriptor } from "../../agents/types.js";
import type { AgentKind, DriverEvent, DriverSessionOptions } from "../../protocol.js";
import { type Json, obj, str, verifyConfig } from "../acp-settings.js";
import { checkDirectory, type DriverContext, LaunchError } from "../base.js";
import { acpEnv, probeLogin, probeVersion } from "../detect.js";
import { acpCommand, acpExecutable } from "../probe.js";
import { JsonRpcPeer, killTree, olderThan, spawnAgent, spawned } from "../process.js";
import { SessionCommands } from "../session-commands.js";
import { versionNotice, versionWarning } from "../version.js";
import {
  type AcpCall,
  CLIENT_INFO,
  INIT_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  resumeMethod,
} from "./protocol.js";

interface ExecutableSnapshot {
  path: string;
  file: string;
  identity: string;
}

function checkInitialIdentity(descriptor: AcpDescriptor<AgentKind>, file: string): void {
  const identified = descriptor.preExecIdentity?.(file);
  if (identified === "unknown") {
    throw new LaunchError(
      `Could not verify the identity of ${descriptor.label}. ${descriptor.installSteps ?? ""}`.trim(),
      "identity_mismatch",
    );
  }
  if (identified === "legacy") {
    throw new LaunchError(`Unsupported legacy ${descriptor.label}.`, "identity_mismatch");
  }
}

function checkLaunchVersion(
  descriptor: AcpDescriptor<AgentKind>,
  version: string | undefined,
  initiator: DriverSessionOptions["initiator"],
  notice: (code: ExternalNoticeCode) => void,
): void {
  if (version === "legacy" || (version && olderThan(version, descriptor.minVersion))) {
    throw new LaunchError(
      `${descriptor.label} requires version ${descriptor.minVersion} or later.`,
      version === "legacy" ? "identity_mismatch" : "outdated",
    );
  }
  const warning = versionWarning(descriptor, version);
  if (!warning) return;
  if (initiator !== "person") {
    throw new LaunchError(
      version
        ? `${warning.replace(/\.$/, "")}; agents cannot start it until it is tested, or start it yourself`
        : `${descriptor.label}'s version could not be checked; agents cannot start it`,
    );
  }
  const code = versionNotice(descriptor.testedUpTo, version);
  if (code) notice(code);
}

async function preflightAcpLaunch<S extends ExecutableSnapshot>(
  deps: LaunchPeerDeps<S>,
): Promise<{ original: S; version: string | undefined }> {
  const { descriptor: d, ctx, opts, snapshot, setVersion, notice } = deps;
  const path = acpExecutable(d, ctx.env);
  if (!path) {
    throw new LaunchError(`${d.label} is not installed on this computer.`, "not_installed");
  }
  const original = snapshot(path);
  const { file } = original;
  checkInitialIdentity(d, file);
  const probeCtx = { ...ctx, home: ctx.home ?? ctx.env.HOME ?? opts.cwd };
  const version = await probeVersion(d, file, probeCtx, "launch");
  setVersion(version);
  checkLaunchVersion(d, version, opts.initiator, notice);
  if ((await probeLogin(d, file, probeCtx)) === false) {
    throw new LaunchError(d.loginSteps, "not_logged_in");
  }
  return { original, version };
}

function spawnAcpChild<S extends ExecutableSnapshot>(deps: LaunchPeerDeps<S>, original: S) {
  const { descriptor: d, ctx, opts, mode, epoch, getEpoch, claimLaunch } = deps;
  if (epoch !== getEpoch()) throw new LaunchError("The launch was stopped.", "stopped");
  checkDirectory(opts.cwd);
  claimLaunch(original);
  const { file } = original;
  if (d.preExecIdentity && d.preExecIdentity(file) !== "ok") {
    throw new LaunchError(
      `Could not verify the identity of ${d.label}. ${d.installSteps ?? ""}`.trim(),
      "identity_mismatch",
    );
  }
  return spawnAgent(
    ...acpCommand(d, file, ctx.env, [...d.acpArgs, ...mode.native.launchArgs]),
    { cwd: opts.cwd, env: acpEnv(d, ctx.env) },
    (child) => deps.recordLaunch(child),
  );
}

async function initializeAcpPeer(
  descriptor: AcpDescriptor<AgentKind>,
  peer: JsonRpcPeer,
  call: AcpCall,
): Promise<"session/resume" | "session/load" | undefined> {
  const init = await call(
    peer,
    "initialize",
    {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: CLIENT_INFO,
    },
    INIT_TIMEOUT_MS,
  );
  if (init.protocolVersion !== 1) {
    throw new LaunchError(
      `This version speaks ACP protocol ${String(init.protocolVersion)}; Capybara supports 1.`,
      "invalid_config",
    );
  }
  if (descriptor.agentName && !descriptor.agentName.test(str(obj(init.agentInfo)?.name) ?? "")) {
    throw new LaunchError(
      `Unexpected ACP agent identity for ${descriptor.label}.`,
      "identity_mismatch",
    );
  }
  return resumeMethod(obj(init.agentCapabilities));
}

async function openAcpSession<S extends ExecutableSnapshot>(
  deps: LaunchPeerDeps<S>,
  peer: JsonRpcPeer,
  commands: SessionCommands,
  method: "session/resume" | "session/load" | undefined,
  version: string | undefined,
): Promise<void> {
  const { opts, epoch, call, getSessionId, setSessionId, getSession, onOpened, emit } = deps;
  const args = { cwd: opts.cwd, mcpServers: [] };
  const opened = (result: unknown) => {
    const session = obj(result) ?? {};
    if (!getSessionId()) {
      const id = str(session.sessionId);
      if (!id || !/^[A-Za-z0-9._:-]{1,256}$/.test(id)) {
        throw new LaunchError("Invalid ACP session identifier.");
      }
      setSessionId(id);
    }
    commands.confirm(epoch, getSessionId());
    onOpened(session);
  };
  const existingSessionId = getSessionId();
  if (existingSessionId !== undefined) {
    if (!method) {
      throw new LaunchError("This version cannot pick a session up.", "resume_failed");
    }
    await call(peer, method, { ...args, sessionId: existingSessionId }, REQUEST_TIMEOUT_MS, opened);
    return;
  }
  await call(peer, "session/new", args, REQUEST_TIMEOUT_MS, opened);
  const sessionId = str(getSession().sessionId);
  if (!sessionId) throw new LaunchError("The agent started no session.");
  setSessionId(sessionId);
  const session = { sessionId, cwd: opts.cwd, ...(version && { version }) };
  if (!opts.launch?.persist) throw new LaunchError("Missing session storage.");
  await opts.launch.persist(session);
  emit({ type: "session", ...session }, epoch);
}

async function applyLaunchSettings(
  opts: DriverSessionOptions,
  applySetting: (category: string, requested: string) => Promise<void>,
  notice: (code: ExternalNoticeCode) => void,
): Promise<void> {
  try {
    if (opts.model) await applySetting("model", opts.model);
    if (opts.effort) await applySetting("thought_level", opts.effort);
  } catch (e) {
    if (e instanceof LaunchError && e.failureCode === "invalid_config") {
      notice("settings_not_applied");
    }
    throw e;
  }
}

export interface LaunchPeerDeps<S extends ExecutableSnapshot> {
  descriptor: AcpDescriptor<AgentKind>;
  ctx: DriverContext;
  opts: DriverSessionOptions;
  mode: LocalAgentModeSpec;
  epoch: number;
  configured: Map<string, string>;
  getEpoch: () => number;
  snapshot: (path: string) => S;
  claimLaunch: (original: S) => void;
  recordLaunch: (child: ChildProcessWithoutNullStreams) => void;
  keepIfCurrent: (epoch: number, proc: ChildProcessWithoutNullStreams) => Promise<void>;
  setVersion: (version: string | undefined) => void;
  notice: (code: ExternalNoticeCode) => void;
  call: AcpCall;
  applySetting: (peer: JsonRpcPeer, category: string, requested: string) => Promise<void>;
  setMode: (peer: JsonRpcPeer) => Promise<void>;
  getPeer: () => JsonRpcPeer | undefined;
  setPeer: (peer: JsonRpcPeer) => void;
  getCommands: () => SessionCommands | undefined;
  setCommands: (commands: SessionCommands) => void;
  getSessionId: () => string | undefined;
  setSessionId: (id: string) => void;
  getSession: () => Json;
  onOpened: (session: Json) => void;
  matchesSession: (id: unknown, cwd: unknown) => boolean;
  setSessionBinding: (same: boolean, canResume: boolean) => void;
  emit: (event: DriverEvent, epoch: number) => void;
  onNotification: (method: string, params: Json, epoch: number) => void;
  onRequest: (
    peer: JsonRpcPeer,
    id: number | string,
    method: string,
    params: Json,
    epoch: number,
  ) => void;
  onProcessClosed: (epoch: number, why: string) => void;
  processFailure: (why: string) => LaunchError;
}

export async function launchAcpPeer<S extends ExecutableSnapshot>(
  deps: LaunchPeerDeps<S>,
): Promise<JsonRpcPeer> {
  const { descriptor: d, opts, epoch, configured } = deps;
  const { original, version } = await preflightAcpLaunch(deps);
  const proc = spawnAcpChild(deps, original);
  const commands = new SessionCommands("acp", epoch, deps.getSessionId());
  try {
    await spawned(proc);
    let closed: string | undefined;
    const peer = new JsonRpcPeer(proc, {
      jsonrpc: true,
      acpStderr: true,
      onNotification: (method, params) => {
        // A natural exit does not advance the epoch. Bind the callback to this launch too.
        if (commands === deps.getCommands()) deps.onNotification(method, params, epoch);
      },
      onRequest: (id, method, params, p) => deps.onRequest(p, id, method, params, epoch),
      onClose: (why) => {
        commands.reset();
        closed = why;
        if (deps.getPeer() === peer) deps.onProcessClosed(epoch, why);
      },
    });
    const method = await initializeAcpPeer(d, peer, deps.call);
    deps.setCommands(commands);
    await openAcpSession(deps, peer, commands, method, version);
    if (opts.model || opts.effort) {
      await applyLaunchSettings(
        opts,
        (category, requested) => deps.applySetting(peer, category, requested),
        deps.notice,
      );
    }
    await deps.setMode(peer);
    await deps.keepIfCurrent(epoch, proc);
    const session = deps.getSession();
    const { sessionId: id, cwd } = session;
    const same = deps.matchesSession(id, cwd);
    if (!same) commands.reset();
    deps.setSessionBinding(same, !!method);
    verifyConfig(session, configured);
    configured.clear();
    if (closed !== undefined) throw deps.processFailure(closed);
    deps.setPeer(peer);
    return peer;
  } catch (e) {
    commands.reset();
    await killTree(proc, 1000);
    throw e;
  }
}
