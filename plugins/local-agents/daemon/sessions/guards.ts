// Admission, identity, and dispatch-generation guards for live sessions and requests.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  externalReviewDigest,
  localAgentModePolicy,
  SERVICE_DISPATCH_GENERATION_FILE,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import { LaunchError } from "../failure.js";
import { type AgentKind, type AgentRequest, isAgentKind } from "../protocol.js";
import { sameTree } from "../trees.js";
import { admittedDirectory } from "../workspace.js";
import type { Live, LiveRequest, OpenRequest, SessionContext, SessionMeta } from "./types.js";

const DISPATCH_GENERATION_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The supervisor publishes this UUID only while dispatch is ready. Keep the
// captured value on the request, never on the live tree that can outlast it.
export function readDispatchGeneration(
  stateDir: string,
  dispatchClosed: boolean,
): string | undefined {
  if (dispatchClosed) return undefined;
  try {
    const value = readFileSync(join(stateDir, SERVICE_DISPATCH_GENERATION_FILE), "utf8");
    if (DISPATCH_GENERATION_RE.test(value)) return value;
  } catch {
    // A missing or unreadable marker denies new work during disconnect and recovery.
  }
  return undefined;
}

export function requireDispatch(ctx: SessionContext, generation: string): void {
  if (ctx.dispatchGeneration() !== generation)
    throw Error("The device connection changed before dispatch.");
}

export function assertLive(ctx: SessionContext, live: Live): void {
  if (ctx.isClosed() || live.revoked || ctx.live.get(live.meta.conversationId) !== live)
    throw Error("The tree has stopped.");
}

export function assertLiveIdentity(live: Live, a: ServiceAdmission): void {
  const original = live.binding;
  const agentInitiatorMismatch =
    a.initiator === "agent" && (original.initiator !== "agent" || a.taskId !== original.taskId);
  if (
    !sameTree(original, a) ||
    original.orgId !== a.orgId ||
    original.accountId !== a.accountId ||
    original.deviceId !== a.deviceId ||
    original.conversationId !== a.conversationId ||
    original.agent !== a.agent ||
    original.mode !== a.mode ||
    original.root !== a.root ||
    original.cwd !== a.cwd ||
    agentInitiatorMismatch ||
    original.modeDigest !== a.modeDigest
  )
    throw Error("Admission does not match this live tree.");
}

export function checkLiveAdmission(
  ctx: SessionContext,
  live: Live,
  a: ServiceAdmission,
  generation: string,
): void {
  assertLiveIdentity(live, a);
  assertLive(ctx, live);
  try {
    admittedDirectory(a, live.meta.cwd, ctx.home);
  } catch {
    throw new LaunchError("The project directory is unavailable.", "invalid_cwd");
  }
  requireDispatch(ctx, generation);
}

export function createTurnGuard(
  ctx: SessionContext,
  live: Live,
  a: ServiceAdmission,
  generation: string,
  id: string,
): () => void {
  return () => {
    checkLiveAdmission(ctx, live, a, generation);
    if (a.action.kind === "answer" || a.action.messageId !== id) throw Error("Wrong turn.");
    live.activeTurnId = id;
  };
}

export function validateDispatchRequest(
  req: Extract<AgentRequest, { op: "start" | "send" }>,
  a: ServiceAdmission,
): AgentKind {
  if (!isAgentKind(a.agent)) throw Error("Unsupported local agent.");
  const { action } = a;
  if ((action.kind !== "launch" && action.kind !== "turn") || action.messageId !== req.messageId)
    throw Error("Wrong action or message.");
  if (
    req.op === "start" &&
    (req.kind !== a.agent || localAgentModePolicy(req.kind, a.initiator, req.mode).mode !== a.mode)
  )
    throw Error("Wrong agent or mode.");
  return a.agent;
}

export function assertExistingSessionIdentity(
  existing: SessionMeta,
  req: Extract<AgentRequest, { op: "start" | "send" }>,
  a: ServiceAdmission,
): void {
  if (
    existing.orgId !== a.orgId ||
    existing.accountId !== a.accountId ||
    existing.deviceId !== a.deviceId ||
    existing.kind !== a.agent ||
    (req.op === "start" && req.cwd !== existing.cwd)
  )
    throw Error("Session identity mismatch.");
}

const ANSWER_DIGEST_RE = /^[0-9a-f]{64}$/;

function assertPositiveAnswerEvidence(
  req: Extract<AgentRequest, { op: "answer" }>,
  decision: "allow" | "allow-session",
  liveRequest: LiveRequest,
  now: number,
): void {
  if (typeof req.digest !== "string" || !ANSWER_DIGEST_RE.test(req.digest)) {
    throw Error("Positive approval requires a valid review digest.");
  }
  if (
    typeof req.expiresAt !== "number" ||
    !Number.isSafeInteger(req.expiresAt) ||
    req.expiresAt <= 0 ||
    now >= req.expiresAt
  ) {
    throw Error("Approval decision has expired or lacks a valid expiry.");
  }
  const review = liveRequest.review;
  if (!review?.complete) {
    throw Error("Approval review is missing or incomplete.");
  }
  const recomputed = externalReviewDigest(review.text);
  if (recomputed !== review.digest || recomputed !== req.digest) {
    throw Error("Approval digest does not match the live request.");
  }
  const scope = Object.getOwnPropertyDescriptor(review.scopes, req.optionId)?.value;
  if (decision === "allow-session") {
    if (scope !== "session" || review.missing.length > 0) {
      throw Error("Session approval is not permitted for this request.");
    }
  } else if (scope !== "once" && scope !== "turn") {
    throw Error("Approval option has no verified scope.");
  } else if (review.missing.length > 0 && scope !== "once") {
    throw Error("Omitted tool details restrict approval to allow once.");
  }
}

export function assertAnswerMatchesPending(
  a: ServiceAdmission,
  req: Extract<AgentRequest, { op: "answer" }>,
  pending: OpenRequest,
  liveRequest: LiveRequest,
  now = Date.now(),
): void {
  const { action } = a;
  if (
    a.initiator !== "person" ||
    action.kind !== "answer" ||
    action.turnId !== pending.turnId ||
    action.turnId !== liveRequest.turnId ||
    action.requestId !== req.requestId ||
    action.optionId !== req.optionId ||
    (action.route === "im" && action.decision !== "deny") ||
    !pending.options.some((o) => o.id === req.optionId && o.decision === action.decision) ||
    !liveRequest.options.some((o) => o.id === req.optionId && o.decision === action.decision)
  )
    throw Error("Answer does not match the pending option.");
  if (action.decision === "allow" || action.decision === "allow-session") {
    assertPositiveAnswerEvidence(req, action.decision, liveRequest, now);
  }
}
