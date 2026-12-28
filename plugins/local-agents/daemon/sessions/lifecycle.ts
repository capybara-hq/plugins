// Session lifecycle operations: recovery after restart, control stops, retirement, termination, and shutdown.

import type { ServiceControlEnvelope, TreeStop } from "@capybara-hq/plugin-sdk";
import { sameTree, targetOf } from "../trees.js";
import { stillAdmittedDirectory } from "../workspace.js";
import { closeRequests, emitExternal, emitState, endTurn } from "./driver-events.js";
import { closeEvents, type EndReason, exclusive, type Live, type SessionContext } from "./types.js";

/** Freeze the driver response while the original live binding still owns the tree. */
function candidate(ctx: SessionContext, live: Live) {
  const { meta, binding } = live;
  if (
    !live.launched ||
    !live.settled ||
    live.unconfirmedIdentities ||
    live.endReason === "failed" ||
    meta.running ||
    meta.pendingTurns.length ||
    live.requests.size ||
    ctx.live.get(binding.conversationId) !== live ||
    meta.conversationId !== binding.conversationId ||
    meta.orgId !== binding.orgId ||
    meta.deviceId !== binding.deviceId ||
    meta.accountId !== binding.accountId ||
    meta.kind !== binding.agent ||
    meta.mode !== binding.mode
  )
    return;
  const latest = meta.handled.at(-1);
  if (!latest || typeof latest === "string" || !sameTree(latest.work, binding)) return;
  const proof = live.driver.resumeEvidence?.();
  if (
    !proof?.sessionId ||
    proof.sessionId !== meta.driverSessionId ||
    proof.cwd !== live.launchCwd ||
    (meta.driverCwd !== undefined && meta.driverCwd !== proof.cwd)
  )
    return;
  return proof.disposition;
}

const VERIFY_MS = 200;

/** A stalled filesystem may occupy one slot, never a growing backlog of optional reads. */
async function verified(ctx: SessionContext, live: Live): Promise<boolean> {
  if (ctx.verifyingResume) return false;
  ctx.verifyingResume = true;
  const deadline = performance.now() + VERIFY_MS;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), VERIFY_MS);
  });
  // The losing promise cannot mutate a fence. Release the slot only once its I/O has settled.
  const check = stillAdmittedDirectory(live.binding, ctx.home, live.launchCwd)
    .then((ok) => ok && performance.now() < deadline && ctx.store.matches(live.meta))
    .catch(() => false)
    .finally(() => {
      ctx.verifyingResume = false;
    });
  try {
    return (await Promise.race([check, timeout])) && performance.now() < deadline;
  } finally {
    clearTimeout(timer);
  }
}

async function stopFenced(ctx: SessionContext, live: Live, mode: "shutdown" | "terminate") {
  let seal: ReturnType<SessionContext["trees"]["fence"]>;
  let resume: ReturnType<typeof candidate>;
  try {
    seal = ctx.trees.fence(live.binding, live.endReason);
    try {
      if (seal) resume = candidate(ctx, live);
    } catch {
      // Failure to collect optional evidence cannot change the stop.
    }
  } finally {
    live.settled = false;
    await live.driver.stop();
  }
  // An exited leader can leave descendants behind. Reap those before any hint I/O.
  // Shutdown retains its existing recovery-time confirmation before publication.
  if (mode === "terminate") await ctx.trees.confirm(live.binding);
  if (seal && resume && (await verified(ctx, live))) seal(live.binding.conversationId, resume);
}

/**
 * The daemon exits: every agent process ends and what the drivers still report is dropped (a
 * turn that was running is reported as interrupted by the next daemon's `recover`).
 */
export async function closeAllSessions(ctx: SessionContext): Promise<void> {
  ctx.trees.close();
  ctx.deltas.close();
  const lives = [...ctx.live.values()];
  for (const live of lives) {
    live.revoked = true;
    clearTimeout(live.timer);
  }
  await Promise.all(
    lives.map((l) =>
      stopFenced(ctx, l, "shutdown").catch((e: unknown) => ctx.log(`stop on close: ${String(e)}`)),
    ),
  );
  await Promise.all(lives.map((l) => l.chain.catch(() => undefined)));
}

/**
 * Close pending requests before recovery publishes any terminal notifications.
 */
export async function recoverSessions(ctx: SessionContext): Promise<void> {
  for (const meta of await ctx.store.list()) {
    const open = meta.openRequests ?? [];
    if (!meta.running && open.length === 0) continue;
    const wasRunning = meta.running;
    const pending = meta.pendingTurns;
    const outstanding = pending?.length ?? meta.outstanding ?? 1;
    meta.running = false;
    meta.pendingTurns = [];
    delete meta.outstanding;
    meta.openRequests = [];
    await ctx.store.write(meta);
    await emitExternal(ctx, meta.conversationId, [
      ...closeEvents(
        open.map((r) => r.requestId),
        "restarted",
      ),
    ]);
    if (wasRunning) {
      for (let i = 0; i < outstanding; i++)
        await emitExternal(ctx, meta.conversationId, [
          {
            type: "external_turn",
            // A legacy journal has no trustworthy binding. Its failure is display only.
            payload: { ...pending?.[i], state: "failed", code: "process_exited" },
          },
        ]);
      await emitState(ctx, meta.conversationId, "idle");
    }
  }
  await ctx.trees.recover();
}

export async function controlTree(
  ctx: SessionContext,
  c: ServiceControlEnvelope,
): Promise<TreeStop> {
  const work = targetOf(c);
  const live = [...ctx.live.values()].find((l) => sameTree(l.binding, work));
  // An incoming placement cannot have accepted a tree before installation.
  if (!ctx.trees.awaitingInstallation(work)) {
    if (live) {
      live.endReason ??= "interrupted";
      await terminateLive(ctx, live, "interrupted");
    } else {
      ctx.trees.fence(work);
      await ctx.trees.confirm(work);
      await ctx.trees.finish(work);
    }
  }
  return ctx.trees.acknowledgeStop(work);
}

export function retireLive(
  ctx: SessionContext,
  live: Live,
  reason: EndReason = "interrupted",
): void {
  live.endReason ??= reason;
  void terminateLive(ctx, live, "interrupted").catch(() =>
    ctx.log("Could not confirm agent tree exit."),
  );
}

async function runTermination(
  ctx: SessionContext,
  live: Live,
  id: string,
  reason: "cancelled" | "interrupted",
): Promise<void> {
  // Even a failed journal write must stop execution. Never acknowledge it as durable.
  await stopFenced(ctx, live, "terminate");
  await exclusive(live, async () => {
    if (ctx.isClosed()) return;
    await closeRequests(ctx, live, reason === "cancelled" ? "cancelled" : "stopped");
    for (const { turnId } of [...live.meta.pendingTurns])
      await endTurn(
        ctx,
        live,
        {
          type: "turn",
          state: "failed",
          code:
            !live.processExited && live.endReason === "interrupted" ? "stopped" : "process_exited",
        },
        turnId,
      );
    await ctx.trees.finish(live.binding);
  });
  ctx.live.delete(id);
}

export async function terminateLive(
  ctx: SessionContext,
  live: Live,
  reason: "cancelled" | "interrupted",
): Promise<void> {
  if (live.stopping) return live.stopping;
  live.revoked = true;
  ctx.observationChanged?.(live);
  live.endReason ??= "interrupted";
  clearTimeout(live.timer);
  const id = live.meta.conversationId;
  ctx.deltas.drop(id);
  live.stopping = runTermination(ctx, live, id, reason).catch((e: unknown) => {
    delete live.stopping;
    if (!ctx.isClosed()) {
      live.retryMs = Math.min(30000, (live.retryMs ?? 250) * 2);
      live.timer = setTimeout(() => retireLive(ctx, live), live.retryMs);
      live.timer.unref();
    }
    throw e;
  });
  return live.stopping;
}
