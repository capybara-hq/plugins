// Driver event translation, open request tracking, turn completion, and durable emission.

import type {
  ExternalConversationState,
  ExternalEvent,
  ExternalRequestCloseReason,
  ExternalTurnFailureCode,
} from "@capybara-hq/plugin-sdk";
import { toExternalEvents } from "../events.js";
import { failureFields } from "../failure.js";
import { type DriverEvent, OPEN_REQUESTS_MAX } from "../protocol.js";
import { persistDriverIdentity } from "./store.js";
import { closeEvents, exclusive, type Live, type SessionContext, takeOpen } from "./types.js";

export async function emitExternal(
  ctx: SessionContext,
  conversationId: string,
  events: ExternalEvent[],
): Promise<void> {
  if (events.length === 0) return;
  await ctx.store.appendEvents(conversationId, events).catch((e: unknown) => {
    ctx.log(`events.jsonl: ${String(e)}`);
  });
  await ctx.emitter.emitEvents(conversationId, events);
}

export function emitState(
  ctx: SessionContext,
  conversationId: string,
  state: ExternalConversationState,
): Promise<void> {
  return ctx.emitter.emit({ conversationId, state });
}

/**
 * Closes the session's open requests with `reason` (nobody can answer them any more): the
 * kernel resolves their inbox items and refuses later answers.
 */
export async function closeRequests(
  ctx: SessionContext,
  live: Live,
  reason: ExternalRequestCloseReason,
  open = takeOpen(live),
): Promise<void> {
  if (open.length === 0) return;
  if (!live.requests.size) ctx.observationChanged?.(live);
  await ctx.store.write(live.meta);
  await emitExternal(ctx, live.meta.conversationId, closeEvents(open, reason));
}

export async function endTurn(
  ctx: SessionContext,
  live: Live,
  e: Extract<DriverEvent, { type: "turn" }>,
  turnId: string,
): Promise<void> {
  const pending = live.meta.pendingTurns;
  const index = pending.findIndex((t) => t.turnId === turnId && t.treeId === live.binding.treeId);
  if (index < 0) return;
  if (live.activeTurnId === turnId) delete live.activeTurnId;
  ctx.deltas.drop(live.meta.conversationId);
  await closeRequests(ctx, live, e.cancelled ? "cancelled" : "turn_ended", takeOpen(live, turnId));
  await emitExternal(
    ctx,
    live.meta.conversationId,
    toExternalEvents(e, { treeId: live.binding.treeId, turnId }),
  );
  pending.splice(index, 1);
  live.meta.running = pending.length > 0;
  await ctx.store.write(live.meta);
  live.settled =
    !live.revoked &&
    !live.meta.running &&
    e.state === "ended" &&
    !e.cancelled &&
    !live.unconfirmedIdentities;
  if (!live.meta.running) await emitState(ctx, live.meta.conversationId, "idle");
}

export async function failTurn(
  ctx: SessionContext,
  live: Live,
  turnId: string,
  cause: unknown,
  fallback: ExternalTurnFailureCode = "other",
): Promise<void> {
  await endTurn(
    ctx,
    live,
    {
      type: "turn",
      state: "failed",
      ...failureFields(cause, fallback),
    },
    turnId,
  );
}

function recordOpenRequests(
  live: Live,
  e: Extract<DriverEvent, { type: "request" }>,
  turnId: string,
  events: ExternalEvent[],
): void {
  for (const event of events) {
    if (event.type !== "external_request") continue;
    const { requestId, options } = event.payload;
    live.requests.set(requestId, e);
    live.meta.openRequests = [
      ...(live.meta.openRequests ?? []).filter((r) => r.requestId !== requestId),
      {
        requestId,
        turnId,
        options: options.flatMap((o) =>
          o.answer ? [{ id: o.id, decision: o.answer.decision }] : [],
        ),
      },
    ];
    if (live.meta.openRequests.length > OPEN_REQUESTS_MAX) {
      const dropped = live.meta.openRequests.shift();
      if (dropped) live.requests.delete(dropped.requestId);
    }
  }
}

async function handleRequestEvent(
  ctx: SessionContext,
  live: Live,
  e: Extract<DriverEvent, { type: "request" }>,
  turnId?: string,
): Promise<void> {
  if (!turnId || turnId !== live.activeTurnId) return;
  const events = toExternalEvents(e, { treeId: live.binding.treeId, turnId });
  const waiting = live.requests.size > 0;
  recordOpenRequests(live, e, turnId, events);
  if (!waiting && live.requests.size) ctx.observationChanged?.(live);
  await ctx.store.write(live.meta);
  await emitExternal(ctx, live.meta.conversationId, events);
  await emitState(ctx, live.meta.conversationId, "waiting");
}

async function applyDriverEvent(
  ctx: SessionContext,
  live: Live,
  e: DriverEvent,
  turnId?: string,
): Promise<void> {
  if (
    ctx.isClosed() ||
    (live.revoked && e.type !== "turn" && e.type !== "session" && e.type !== "notice")
  )
    return;
  switch (e.type) {
    case "session":
      await persistDriverIdentity(ctx.store, live.meta, { driverSessionId: e.sessionId });
      if (e.cwd === undefined || e.cwd === live.launchCwd) live.unconfirmedIdentities--;
      return;
    case "turn":
      if (turnId) await endTurn(ctx, live, e, turnId);
      return;
    case "request":
      await handleRequestEvent(ctx, live, e, turnId);
      return;
    default:
      await emitExternal(ctx, live.meta.conversationId, toExternalEvents(e));
  }
}

export function onDriverEvent(
  ctx: SessionContext,
  live: Live,
  e: DriverEvent,
  turnId?: string,
): void {
  if (live.revoked) return;
  if (e.type === "session") {
    live.settled = false;
    live.unconfirmedIdentities++;
  }
  if (e.type === "delta") {
    // live text, best effort: coalesced and never queued behind (or ahead of) durable events
    if (!ctx.isClosed()) ctx.deltas.offer(live.meta.conversationId, e.messageId, e.text);
    return;
  }
  // the whole text goes out durably now: what still waits of its partial text is stale
  if (e.type === "message") ctx.deltas.drop(live.meta.conversationId, e.messageId);
  if (e.type === "turn" && live.activeTurnId === turnId) delete live.activeTurnId;
  void exclusive(live, () => applyDriverEvent(ctx, live, e, turnId)).catch((err: unknown) =>
    ctx.log(`driver event: ${String(err)}`),
  );
}
