// Driver event translation, open request tracking, turn completion, and durable emission.

import type {
  ExternalConversationState,
  ExternalEvent,
  ExternalRequestCloseReason,
  ExternalTurnFailureCode,
} from "@capybara-hq/plugin-sdk";
import { parseExternalEvents } from "@capybara-hq/plugin-sdk";
import { deepFreeze } from "../drivers/approval-review.js";
import { toExternalEvents } from "../events.js";
import { failureFields } from "../failure.js";
import { type DriverEvent, OPEN_REQUESTS_MAX } from "../protocol.js";
import { sameTree } from "../trees.js";
import { persistDriverIdentity } from "./store.js";
import { closeEvents, exclusive, type Live, type SessionContext, takeOpen } from "./types.js";

async function journal(
  ctx: SessionContext,
  conversationId: string,
  events: ExternalEvent[],
): Promise<boolean> {
  try {
    await ctx.store.appendEvents(conversationId, events);
    return true;
  } catch (e) {
    ctx.log(`events.jsonl: ${String(e)}`);
    return false;
  }
}

export async function emitExternal(
  ctx: SessionContext,
  conversationId: string,
  events: ExternalEvent[],
): Promise<void> {
  if (events.length === 0) return;
  if (!(await journal(ctx, conversationId, events))) {
    const live = ctx.live.get(conversationId);
    if (live) delete live.reply;
  }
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

function liveLaunch(ctx: SessionContext, live: Live, turnId: string): boolean {
  const { binding, meta } = live;
  const receipt = meta.handled[0];
  return !!(
    live.launched &&
    !live.revoked &&
    !live.processExited &&
    !live.endReason &&
    !live.stopping &&
    !ctx.isClosed() &&
    ctx.live.get(meta.conversationId) === live &&
    meta.running &&
    !live.unconfirmedIdentities &&
    meta.driverSessionId?.trim() &&
    meta.pendingTurns.length === 1 &&
    meta.handled.length === 1 &&
    receipt &&
    typeof receipt !== "string" &&
    receipt.messageId === turnId &&
    sameTree(receipt.work, binding) &&
    binding.action.kind === "launch" &&
    binding.action.messageId === turnId
  );
}

// Journal the ordinary terminal first. A stop or a second input can arrive during
// that write. Only the outgoing terminal may carry the live, one-shot assertion.
function projectReply(
  ctx: SessionContext,
  live: Live,
  e: Extract<DriverEvent, { type: "turn" }>,
  turnId: string,
  events: ExternalEvent[],
): ExternalEvent[] {
  const reply = live.reply;
  delete live.reply;
  const terminal = events[0];
  if (!reply) return events;
  try {
    if (
      e.state !== "ended" ||
      e.cancelled ||
      e.error !== undefined ||
      e.code !== undefined ||
      e.diagnostic !== undefined ||
      terminal?.type !== "external_turn" ||
      !liveLaunch(ctx, live, turnId)
    )
      return events;
    const proof = Object.getOwnPropertyDescriptor(e, "replyMessageId");
    const messageIds = reply.finish(proof?.enumerable ? proof.value : undefined);
    if (messageIds)
      return parseExternalEvents([
        { type: "external_turn", payload: { ...terminal.payload, completedReply: { messageIds } } },
      ]);
  } catch {
    // Optional proof cannot interfere with ordinary settlement.
  }
  return events;
}

export async function endTurn(
  ctx: SessionContext,
  live: Live,
  e: Extract<DriverEvent, { type: "turn" }>,
  turnId: string,
): Promise<void> {
  const pending = live.meta.pendingTurns;
  const index = pending.findIndex((t) => t.turnId === turnId && t.treeId === live.binding.treeId);
  if (index < 0) {
    delete live.reply;
    return;
  }
  if (live.activeTurnId === turnId) delete live.activeTurnId;
  ctx.deltas.drop(live.meta.conversationId);
  await closeRequests(ctx, live, e.cancelled ? "cancelled" : "turn_ended", takeOpen(live, turnId));
  const events = toExternalEvents(e, { treeId: live.binding.treeId, turnId });
  const id = live.meta.conversationId;
  if (!(await journal(ctx, id, events))) delete live.reply;
  await ctx.emitter.emitEvents(id, projectReply(ctx, live, e, turnId, events));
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
): { superseded: string[]; accepted: ExternalEvent[] } {
  const superseded: string[] = [];
  const accepted: ExternalEvent[] = [];
  for (const event of events) {
    if (event.type !== "external_request") {
      accepted.push(event);
      continue;
    }
    const { requestId, options, review } = event.payload;
    if (live.requests.has(requestId)) {
      // Minimal collision guard: close the active request and reject the duplicate without renumbering.
      live.requests.delete(requestId);
      live.meta.openRequests = (live.meta.openRequests ?? []).filter(
        (r) => r.requestId !== requestId,
      );
      superseded.push(requestId);
      continue;
    }
    const frozenOptions = deepFreeze(
      options.flatMap((o) => (o.answer ? [{ id: o.id, decision: o.answer.decision }] : [])),
    );
    live.requests.set(requestId, {
      requestId,
      driverRequestId: e.requestId,
      turnId,
      options: frozenOptions,
      ...(review !== undefined && { review: deepFreeze(review) }),
    });
    live.meta.openRequests = [
      ...(live.meta.openRequests ?? []).filter((r) => r.requestId !== requestId),
      {
        requestId,
        turnId,
        options: frozenOptions.map((o) => ({ id: o.id, decision: o.decision })),
      },
    ];
    if (live.meta.openRequests.length > OPEN_REQUESTS_MAX) {
      const dropped = live.meta.openRequests.shift();
      if (dropped) live.requests.delete(dropped.requestId);
    }
    accepted.push(event);
  }
  return { superseded, accepted };
}

async function handleRequestClosedEvent(
  ctx: SessionContext,
  live: Live,
  e: Extract<DriverEvent, { type: "request_closed" }>,
): Promise<void> {
  const [event] = toExternalEvents(e);
  if (event?.type !== "external_request_closed") return;
  const { requestId, reason } = event.payload;
  const hadLive = live.requests.delete(requestId);
  const open = live.meta.openRequests ?? [];
  const nextOpen = open.filter((r) => r.requestId !== requestId);
  const hadOpen = nextOpen.length !== open.length;
  if (!hadLive && !hadOpen) return;
  live.meta.openRequests = nextOpen;
  if (!live.requests.size) ctx.observationChanged?.(live);
  await ctx.store.write(live.meta);
  await emitExternal(ctx, live.meta.conversationId, closeEvents([requestId], reason));
}

async function handleRequestEvent(
  ctx: SessionContext,
  live: Live,
  e: Extract<DriverEvent, { type: "request" }>,
  turnId?: string,
): Promise<void> {
  if (!turnId || turnId !== live.activeTurnId) {
    delete live.reply;
    return;
  }
  const events = toExternalEvents(e, { treeId: live.binding.treeId, turnId });
  const hasRequest = events.some((ev) => ev.type === "external_request");
  if (!hasRequest) {
    // No usable options remained (e.g. approval_unavailable notice): emit immediately and stay running.
    await emitExternal(ctx, live.meta.conversationId, events);
    return;
  }
  const waiting = live.requests.size > 0;
  const { superseded, accepted } = recordOpenRequests(live, e, turnId, events);
  if (waiting !== live.requests.size > 0) ctx.observationChanged?.(live);
  await ctx.store.write(live.meta);
  if (superseded.length > 0) {
    await emitExternal(ctx, live.meta.conversationId, closeEvents(superseded, "superseded"));
    const refusal =
      e.options.find((o) => o.decision === "deny") ??
      e.options.find((o) => o.decision === "cancel");
    if (refusal) {
      await live.driver.answer(e.requestId, refusal.id).catch((err: unknown) => {
        ctx.log(`duplicate request refusal: ${String(err)}`);
      });
    }
  }
  const acceptedRequest = accepted.some((ev) => ev.type === "external_request");
  if (accepted.length > 0) {
    await emitExternal(ctx, live.meta.conversationId, accepted);
  }
  if (acceptedRequest) {
    await emitState(ctx, live.meta.conversationId, "waiting");
  }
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
    case "message": {
      const events = toExternalEvents(e);
      const id = live.meta.conversationId;
      if (!live.reply) return emitExternal(ctx, id, events);
      const written = await journal(ctx, id, events);
      const queued = await ctx.emitter.emitMessage(id, events);
      if (!written || !queued || !live.meta.driverSessionId) delete live.reply;
      else live.reply?.observe(e, events);
      return;
    }
    case "session":
      if (live.reply && (live.meta.driverSessionId !== undefined || !e.sessionId.trim()))
        delete live.reply;
      await persistDriverIdentity(ctx.store, live.meta, { driverSessionId: e.sessionId });
      if (e.cwd === undefined || e.cwd === live.launchCwd) live.unconfirmedIdentities--;
      return;
    case "turn":
      if (turnId) await endTurn(ctx, live, e, turnId);
      return;
    case "request":
      await handleRequestEvent(ctx, live, e, turnId);
      return;
    case "request_closed":
      await handleRequestClosedEvent(ctx, live, e);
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
  // The active turn is cleared synchronously, before queued writes run. Check
  // attribution here so a missing, foreign or duplicate terminal poisons the chain.
  if (
    live.reply &&
    (live.revoked ||
      live.processExited ||
      ctx.isClosed() ||
      !turnId ||
      turnId !== live.activeTurnId ||
      live.binding.action.kind !== "launch" ||
      turnId !== live.binding.action.messageId ||
      (e.type === "notice" && (e.code === "output_limit" || e.code === "binary_changed")))
  )
    delete live.reply;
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
  void exclusive(live, async () => {
    try {
      await applyDriverEvent(ctx, live, e, turnId);
    } catch (err) {
      // Clear before the next queued event can run, including a waiting terminal.
      delete live.reply;
      ctx.log(`driver event: ${String(err)}`);
    }
  });
}
