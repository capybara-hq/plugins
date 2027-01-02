// Request execution: start/resume launch, follow-up turns, and request answers.

import type { LocalAgentModeSpec, ServiceAdmission } from "@capybara-hq/plugin-sdk";
import { driverMode, mappingDigest } from "../drivers/modes.js";
import { recordProcess } from "../drivers/process.js";
import { LaunchError } from "../failure.js";
import {
  type AgentKind,
  type AgentRequest,
  type DriverSessionOptions,
  isAgentKind,
} from "../protocol.js";
import { ServiceRestarting, sameTree, targetOf } from "../trees.js";
import { admittedDirectory } from "../workspace.js";
import { closeRequests, emitState, failTurn, onDriverEvent } from "./driver-events.js";
import {
  assertAnswerMatchesPending,
  assertExistingSessionIdentity,
  assertLive,
  assertLiveIdentity,
  checkLiveAdmission,
  createTurnGuard,
  requireDispatch,
  validateDispatchRequest,
} from "./guards.js";
import { retireLive, terminateLive } from "./lifecycle.js";
import { ReplyFragments } from "./reply-fragments.js";
import { persistDriverIdentity } from "./store.js";
import {
  type DispatchResult,
  exclusive,
  HANDLED_MAX,
  type Live,
  NOT_FOUND_MESSAGE,
  RESUME_FAILED_MESSAGE,
  type Receipt,
  reported,
  requestClosed,
  type SessionContext,
  type SessionMeta,
  TreeGone,
} from "./types.js";

function createInitialMeta(
  req: Extract<AgentRequest, { op: "start" | "send" }>,
  a: ServiceAdmission,
  agent: AgentKind,
): SessionMeta {
  return {
    conversationId: req.conversationId,
    kind: agent,
    orgId: a.orgId,
    accountId: a.accountId,
    deviceId: a.deviceId,
    cwd: req.op === "start" ? req.cwd : null,
    ...(req.op === "start" && req.model !== undefined && { model: req.model }),
    ...(req.op === "start" && req.effort !== undefined && { effort: req.effort }),
    mode: a.mode,
    handled: [],
    pendingTurns: [],
    running: false,
  };
}

function resolveLaunchCwd(ctx: SessionContext, a: ServiceAdmission, meta: SessionMeta): string {
  const cwd = admittedDirectory(a, meta.cwd, ctx.home, !meta.driverCwd);
  if (meta.driverCwd !== undefined && meta.driverCwd !== cwd)
    throw Error("Stored session directory differs from admission.");
  return cwd;
}

function buildLaunchOptions(
  ctx: SessionContext,
  live: Live,
  conversationId: string,
  a: ServiceAdmission,
  generation: string,
  mapping: LocalAgentModeSpec,
  cwd: string,
  checkTurn: () => void,
): DriverSessionOptions {
  const { meta } = live;
  return {
    initiator: a.initiator,
    ...(meta.driverCwd !== undefined && { storedCwd: meta.driverCwd }),
    conversationId,
    cwd,
    mode: a.mode,
    checkTurn,
    ...(meta.model !== undefined && { model: meta.model }),
    ...(meta.effort !== undefined && { effort: meta.effort }),
    launch: {
      mapping: (kind, id) => {
        if (kind !== a.agent || id !== mapping.id) throw Error("Wrong agent or mode.");
        return mapping;
      },
      persist: async (session) => {
        checkLiveAdmission(ctx, live, a, generation);
        if (session.cwd !== cwd) throw Error("Session directory differs from admission.");
        live.unconfirmedIdentities++;
        await persistDriverIdentity(ctx.store, meta, {
          driverSessionId: session.sessionId,
          driverCwd: cwd,
          ...(session.version !== undefined && { driverVersion: session.version }),
        });
        live.unconfirmedIdentities--;
        checkLiveAdmission(ctx, live, a, generation);
      },
      claim: () => checkLiveAdmission(ctx, live, a, generation),
      record: (child) => {
        // The helper waits for durable registration before opening the launch gate.
        checkLiveAdmission(ctx, live, a, generation);
        recordProcess(child, (processes) => {
          if (live.revoked) return;
          try {
            const leader = processes[0];
            if (!leader) throw Error("Missing agent group.");
            ctx.trees.update(a, { processes, group: { pgid: leader[0], start: leader[1] } });
            assertLive(ctx, live);
          } catch (e) {
            retireLive(ctx, live, "failed");
            throw e;
          }
        });
        checkLiveAdmission(ctx, live, a, generation);
      },
      ...(ctx.observationChanged && {
        observationChanged: () => ctx.observationChanged?.(live),
      }),
      exited: (reason) => {
        live.processExited = true;
        retireLive(ctx, live, reason);
      },
    },
  };
}

async function handleLaunchFailure(
  ctx: SessionContext,
  live: Live,
  req: Extract<AgentRequest, { op: "start" | "send" }>,
  existing: SessionMeta | undefined,
  e: unknown,
): Promise<never> {
  if (!live.revoked) {
    try {
      await exclusive(live, () =>
        failTurn(ctx, live, req.messageId, e, existing ? "resume_failed" : "start_failed"),
      );
    } finally {
      live.endReason ??= "failed";
      await terminateLive(ctx, live, "interrupted");
    }
    if (!existing) await ctx.store.remove(req.conversationId);
  }
  throw reported(e);
}

async function dispatchTurn(
  ctx: SessionContext,
  req: Extract<AgentRequest, { op: "start" | "send" }>,
  a: ServiceAdmission,
  generation: string,
  current: Live | undefined,
  previous: Receipt | string | undefined,
): Promise<void> {
  if (!current || current.revoked || !sameTree(current.binding, a)) {
    if (previous) throw Error("A previous tree already accepted this message.");
    throw new TreeGone();
  }
  if (previous || current.meta.pendingTurns.some((t) => t.turnId === req.messageId)) return;
  if (req.op !== "send") throw Error("A launch cannot replace a live tree.");
  checkLiveAdmission(ctx, current, a, generation);
  delete current.reply;
  await exclusive(current, async () => {
    if (current.revoked) throw new TreeGone();
    checkLiveAdmission(ctx, current, a, generation);
    const meta = current.meta;
    meta.handled = [...meta.handled, { messageId: req.messageId, work: targetOf(a) }].slice(
      -HANDLED_MAX,
    );
    current.settled = false;
    meta.running = true;
    meta.pendingTurns.push({ treeId: a.treeId, turnId: req.messageId });
    await ctx.store.write(meta);
    if (req.interrupt)
      await closeRequests(ctx, current, current.driver.interruptReason ?? "superseded");
    await emitState(ctx, req.conversationId, "running");
    try {
      checkLiveAdmission(ctx, current, a, generation);
      await current.driver.send(req.text, req.interrupt, {
        messageId: req.messageId,
        checkTurn: createTurnGuard(ctx, current, a, generation, req.messageId),
        ...(a.initiator === "person" && {
          checkSteer: () => checkLiveAdmission(ctx, current, a, generation),
        }),
      });
    } catch (e) {
      if (!current.revoked) await failTurn(ctx, current, req.messageId, e);
      throw reported(e);
    }
  });
}

async function retirePreviousTreeForLaunch(
  ctx: SessionContext,
  current: Live,
  a: ServiceAdmission,
): Promise<void> {
  if (!current.revoked || sameTree(current.binding, a))
    throw Error("A launch requires a fresh tree.");
  try {
    await terminateLive(ctx, current, "interrupted");
  } catch {
    throw new ServiceRestarting("reconciliation_pending");
  }
}

async function launchSession(
  ctx: SessionContext,
  req: Extract<AgentRequest, { op: "start" | "send" }>,
  a: ServiceAdmission,
  agent: AgentKind,
  generation: string,
  mapping: LocalAgentModeSpec,
  current: Live | undefined,
  existing: SessionMeta | undefined,
): Promise<void> {
  if (current) await retirePreviousTreeForLaunch(ctx, current, a);
  if (!existing && req.op !== "start") throw new LaunchError(NOT_FOUND_MESSAGE, "resume_failed");
  if (existing && existing.mode !== a.mode && a.initiator !== "person")
    throw Error("Only the owner can change modes.");
  const id = req.conversationId;
  const meta = existing ?? createInitialMeta(req, a, agent);
  requireDispatch(ctx, generation);
  ctx.trees.claim(a);
  let cwd: string;
  try {
    cwd = resolveLaunchCwd(ctx, a, meta);
  } catch {
    ctx.trees.fence(a, "failed");
    await ctx.trees.finish(a);
    throw new LaunchError("The project directory is unavailable.", "invalid_cwd");
  }
  meta.mode = a.mode;
  meta.running = true;
  meta.pendingTurns = [{ treeId: a.treeId, turnId: req.messageId }];
  meta.handled = [...meta.handled, { messageId: req.messageId, work: targetOf(a) }].slice(
    -HANDLED_MAX,
  );
  const live: Live = {
    meta,
    driver: ctx.registry.create(meta.kind, (e, turnId) => onDriverEvent(ctx, live, e, turnId)),
    binding: a,
    launchCwd: cwd,
    unconfirmedIdentities: 0,
    chain: Promise.resolve(),
    requests: new Map(),
  };
  if (!current && !existing && req.op === "start" && agent === "codex" && a.initiator === "person")
    live.reply = new ReplyFragments();
  ctx.live.set(id, live);
  const checkTurn = createTurnGuard(ctx, live, a, generation, req.messageId);
  const opts = buildLaunchOptions(ctx, live, id, a, generation, mapping, cwd, checkTurn);
  try {
    await exclusive(live, async () => {
      await ctx.store.write(meta);
      await emitState(ctx, id, "running");
      checkLiveAdmission(ctx, live, a, generation);
      if (existing) {
        if (!meta.driverSessionId || !(await live.driver.resume(meta.driverSessionId, opts)))
          throw new LaunchError(RESUME_FAILED_MESSAGE, "resume_failed");
        checkLiveAdmission(ctx, live, a, generation);
        await live.driver.send(req.text, false, { messageId: req.messageId, checkTurn });
      } else {
        await live.driver.start({ ...opts, text: req.text, messageId: req.messageId });
      }
      live.launched = true;
    });
  } catch (e) {
    delete live.reply;
    await handleLaunchFailure(ctx, live, req, existing, e);
  }
}

async function dispatchSession(
  ctx: SessionContext,
  req: Extract<AgentRequest, { op: "start" | "send" }>,
  a: ServiceAdmission,
  generation: string,
  mapping: LocalAgentModeSpec,
): Promise<DispatchResult> {
  const agent = validateDispatchRequest(req, a);
  const id = req.conversationId;
  const current = ctx.live.get(id);
  const existing = current?.meta ?? (await ctx.store.read(id));
  if (existing) assertExistingSessionIdentity(existing, req, a);
  const previous = existing?.handled.find(
    (r) => (typeof r === "string" ? r : r.messageId) === req.messageId,
  );
  if (current && sameTree(current.binding, a)) assertLiveIdentity(current, a);
  if (a.action.kind === "launch" && previous) {
    if (typeof previous === "string") throw Error("Cannot verify the original tree receipt.");
    if (sameTree(previous.work, a)) return;
    // A separate receipt never grants or stops the tree that accepted the message.
    await ctx.trees.unused(a);
    return "already_handled";
  }
  if (a.action.kind === "turn") {
    await dispatchTurn(ctx, req, a, generation, current, previous);
    return;
  }
  await launchSession(ctx, req, a, agent, generation, mapping, current, existing);
}

async function answerSession(
  ctx: SessionContext,
  req: Extract<AgentRequest, { op: "answer" }>,
  a: ServiceAdmission,
  generation: string,
): Promise<void> {
  const live = ctx.live.get(req.conversationId);
  if (!live || live.revoked || !sameTree(live.binding, a)) throw new TreeGone();
  await exclusive(live, async () => {
    if (live.revoked) throw new TreeGone();
    checkLiveAdmission(ctx, live, a, generation);
    const pending = live.meta.openRequests?.find((r) => r.requestId === req.requestId);
    const original = live.requests.get(req.requestId);
    if (!pending || !original || pending.turnId !== live.activeTurnId) throw requestClosed();
    const now = Date.now();
    assertAnswerMatchesPending(a, req, pending, original, now);
    requireDispatch(ctx, generation);
    delete live.reply;
    if (a.action.kind !== "answer") throw Error("Expected answer admission.");
    const delivered = await live.driver.answer(original.driverRequestId, req.optionId, {
      decision: a.action.decision,
      ...(req.digest !== undefined && { digest: req.digest }),
      ...(req.expiresAt !== undefined && { expiresAt: req.expiresAt }),
      now,
    });
    if (!delivered) throw requestClosed();
    live.requests.delete(req.requestId);
    if (!live.requests.size) ctx.observationChanged?.(live);
    live.meta.openRequests = (live.meta.openRequests ?? []).filter((r) => r !== pending);
    await ctx.store.write(live.meta);
    await emitState(ctx, req.conversationId, "running");
  });
}

export async function executeRequest(
  ctx: SessionContext,
  req: Extract<AgentRequest, { conversationId: string }>,
  a?: ServiceAdmission,
  generation?: string,
): Promise<DispatchResult> {
  const id = req.conversationId;
  if (ctx.isClosed()) throw Error("Service is closing.");
  if (req.op === "delete" || req.op === "stop") {
    const live = ctx.live.get(id);
    if (live && req.op === "delete") live.settled = false;
    if (live) await terminateLive(ctx, live, "cancelled");
    if (req.op === "delete") await ctx.store.remove(id);
    return;
  }
  if (!a || a.conversationId !== id) throw Error("Missing or mismatched admission.");
  if (!generation) throw Error("The device is not ready for dispatch.");
  requireDispatch(ctx, generation);
  if (!isAgentKind(a.agent)) throw Error("Unsupported local agent.");
  const mapping = driverMode(a.agent, a.mode);
  if (mappingDigest(a.agent, mapping) !== a.modeDigest)
    throw Error("The agent mode mapping has changed.");
  ctx.trees.validate(a);
  if (req.op === "answer") {
    await answerSession(ctx, req, a, generation);
    return;
  }
  return dispatchSession(ctx, req, a, generation, mapping);
}
