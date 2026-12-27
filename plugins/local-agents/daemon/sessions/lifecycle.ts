// Session lifecycle operations: recovery after restart, control stops, retirement, termination, and shutdown.

import type { ServiceControlEnvelope, TreeStop } from "@capybara-hq/plugin-sdk";
import { sameTree, targetOf } from "../trees.js";
import { closeRequests, emitExternal, emitState, endTurn } from "./driver-events.js";
import { closeEvents, type EndReason, exclusive, type Live, type SessionContext } from "./types.js";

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
    try {
      ctx.trees.fence(live.binding);
    } catch {
      ctx.log("Could not persist tree fence on shutdown.");
    }
  }
  await Promise.all(
    lives.map((l) => l.driver.stop().catch((e: unknown) => ctx.log(`stop on close: ${String(e)}`))),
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
  try {
    ctx.trees.fence(live.binding, live.endReason);
  } finally {
    await live.driver.stop();
  }
  await ctx.trees.confirm(live.binding);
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
