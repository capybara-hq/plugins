import { randomUUID } from "node:crypto";
import { parseLocalGoalObservation } from "@capybara-hq/plugin-sdk";

// Private protocol experiment only. No daemon command, routing or lifecycle registration.
const reviewedVersion = "0.180.0-alpha.5.1";
type Status = "active" | "paused" | "complete" | "blocked" | "usageLimited" | "budgetLimited";
interface Goal {
  threadId: string;
  objective: string;
  status: Status;
  createdAt: number;
  updatedAt: number;
  timeUsedSeconds: number;
  tokensUsed: number;
  tokenBudget?: number | null;
}
type Observation = Readonly<Goal> | null | undefined;
type Method = "thread/goal/get" | "thread/goal/set" | "thread/goal/clear" | "turn/interrupt";
export type GoalAction =
  | { kind: "read" | "pause" | "resume" | "clear" | "stop" }
  | { kind: "set"; objective: string; tokenBudget?: number };

// Supplied by the enclosing driver, never by a client. The generation must also
// change on scope loss. ownerAction is live authority for this exact operation.
export interface GoalBinding {
  peer: { request(method: Method, params: unknown, timeoutMs: number): Promise<unknown> };
  generation: number;
  // Advance on every goal notification, even if the values repeat within one second.
  goalRevision: number;
  version: string;
  threadId: string;
  turnId: string | null;
  goal: Observation;
  goalOwnsTurn: boolean;
  ownerAction: boolean;
  pendingRequest: boolean;
}

interface Outcome {
  goal: Observation;
  ack?: "accepted" | "refused" | "unknown";
  turn?: "interrupted" | "ended" | "successor" | "unknown";
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function observation(reply: unknown, threadId: string): Observation {
  const value = object(reply)?.goal;
  if (value === null) return null;
  const goal = object(value);
  if (!goal || goal.threadId !== threadId) return;
  const { status, objective, createdAt, updatedAt, timeUsedSeconds, tokensUsed, tokenBudget } =
    goal;
  if (
    status !== "active" &&
    status !== "paused" &&
    status !== "complete" &&
    status !== "blocked" &&
    status !== "usageLimited" &&
    status !== "budgetLimited"
  )
    return;
  if (
    typeof objective !== "string" ||
    !objective.trim() ||
    !count(createdAt) ||
    !count(updatedAt) ||
    !count(timeUsedSeconds) ||
    !count(tokensUsed)
  )
    return;
  if (tokenBudget != null && !count(tokenBudget)) return;
  return {
    threadId,
    status,
    objective,
    createdAt,
    updatedAt,
    timeUsedSeconds,
    tokensUsed,
    tokenBudget: tokenBudget ?? null,
  };
}

function sameGoal(a: Goal, b: Goal): boolean {
  return (
    a.threadId === b.threadId &&
    a.createdAt === b.createdAt &&
    a.objective === b.objective &&
    (a.tokenBudget ?? null) === (b.tokenBudget ?? null)
  );
}
function unchanged(a: Observation, b: Observation): boolean {
  if (!a || !b) return a === b;
  return (
    sameGoal(a, b) &&
    a.updatedAt === b.updatedAt &&
    a.status === b.status &&
    a.tokensUsed === b.tokensUsed &&
    a.timeUsedSeconds === b.timeUsedSeconds
  );
}

// The peer has its own request IDs and timeout. Bound this wait independently
// so even a wedged peer cannot consume the reserved interrupt window.
async function bounded(work: Promise<unknown>, ms: number, signal: AbortSignal): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: () => void = () => {};
  const limit = new Promise<void>((done) => {
    cancel = done;
    timer = setTimeout(done, ms);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) done();
  });
  try {
    return await Promise.race([work, limit]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

/** One pre-authorized observation on a verified peer. No generic operation or mutation surface. */
export interface CodexGoalSource {
  readonly peer: {
    request(
      method: "thread/goal/get",
      params: { threadId: string },
      timeoutMs: number,
    ): Promise<unknown>;
  };
  readonly version: string;
  readonly threadId: string;
  /** Recheck the exact person, process, thread, turn and notification generation. */
  current(): boolean;
}

function projectGoal(reply: unknown, threadId: string) {
  const row = object(reply);
  if (!row || !Object.hasOwn(row, "goal")) return;
  const goal = observation(row, threadId);
  if (goal === undefined) return;
  if (goal === null) return parseLocalGoalObservation({ state: "absent" });
  const { objective, status, timeUsedSeconds, tokensUsed, tokenBudget } = goal;
  return parseLocalGoalObservation({
    state: "present",
    objective,
    status,
    timeUsedSeconds,
    tokensUsed,
    ...(tokenBudget != null && { tokenBudget }),
  });
}

export async function readCodexGoal(
  source: CodexGoalSource,
  signal: AbortSignal,
  remaining: () => number,
) {
  const { threadId, version, peer } = source;
  if (version !== reviewedVersion || !threadId.trim()) return;
  const start = performance.now();
  const budget = remaining();
  if (!Number.isSafeInteger(budget) || budget <= 0 || budget > 5000) return;
  let until = start + budget;
  const left = () => {
    const ms = remaining();
    const now = performance.now();
    if (!Number.isSafeInteger(ms) || ms <= 0 || now < start) until = -Infinity;
    else until = Math.min(until, now + ms);
    return Math.floor(until - now);
  };
  const current = () =>
    source.peer === peer &&
    source.threadId === threadId &&
    source.version === version &&
    source.current() === true &&
    !signal.aborted &&
    left() > 0;
  if (!current()) return;
  const ms = left();
  if (ms <= 0) return;
  let reply: unknown;
  try {
    const work = peer.request("thread/goal/get", { threadId }, ms);
    reply = await bounded(work, Math.max(0, left()), signal);
  } catch {
    // No diagnostic, subscription or prompt text crosses the driver boundary.
  }
  if (!current()) return;
  const value = projectGoal(reply, threadId);
  if (!current()) return;
  return {
    observation: value ?? ({ state: "unknown" } as const),
    revision: value ? randomUUID() : null,
    current,
  };
}

export class CodexGoalOperation {
  private readonly pinned: Readonly<GoalBinding>;
  private readonly action: Readonly<GoalAction>;
  private readonly terminal: Promise<unknown>;
  private used = false;
  constructor(
    action: GoalAction,
    private readonly live: () => GoalBinding | undefined,
    private readonly signal: AbortSignal,
    // Bound by the driver when this turn starts. Never use the next terminal event.
    terminal: Promise<unknown>,
  ) {
    // The terminal stream may close during a pending pause or before an early return.
    this.terminal = terminal.catch(() => undefined);
    const binding = live();
    if (!binding) throw Error("No live Codex thread.");
    this.pinned = { ...binding, goal: binding.goal && { ...binding.goal } };
    this.action = { ...action };
  }

  private current(): GoalBinding | undefined {
    const p = this.pinned,
      now = this.live();
    if (
      this.signal.aborted ||
      !p.threadId ||
      !now ||
      now.generation !== p.generation ||
      now.peer !== p.peer ||
      now.threadId !== p.threadId ||
      now.version !== p.version
    )
      return;
    if (this.action.kind !== "read" && (!p.ownerAction || !now.ownerAction)) return;
    return now;
  }

  private matches(scope: "turn" | "thread" = "turn"): boolean {
    const now = this.current();
    if (!now) return false;
    if (scope === "thread" || now.turnId === this.pinned.turnId) return true;
    return this.action.kind === "stop" && now.turnId === null;
  }

  // A notification can overtake a read while we wait for terminal evidence.
  // Accept it only if the live binding stayed pinned or agrees with the read.
  private confirmed(readback: Observation, scope: "turn" | "thread" = "turn"): Observation {
    const now = this.current();
    if (!now || !this.matches(scope)) return;
    const pinned =
      now.goalRevision === this.pinned.goalRevision && unchanged(this.pinned.goal, now.goal);
    if (pinned || unchanged(now.goal, readback)) return readback;
  }

  private async request(method: Method, fields: Record<string, unknown>, until: number) {
    const ms = Math.floor(until - performance.now());
    // Dispatch writes only against the pinned turn. A get is read-only and
    // the caller may be reconciling a mutation that has already started work.
    if (ms <= 0 || !this.current()) return;
    if (method !== "thread/goal/get" && !this.matches()) return;
    const { peer, threadId, version } = this.pinned;
    if (method !== "turn/interrupt" && version !== reviewedVersion) return;
    try {
      const result = await bounded(
        peer.request(method, { threadId, ...fields }, ms),
        ms,
        this.signal,
      );
      if (this.current()) return result;
    } catch {
      return undefined;
    }
  }

  private async read(until: number, scope: "turn" | "thread" = "turn"): Promise<Observation> {
    if (!this.matches(scope)) return;
    const reply = await this.request("thread/goal/get", {}, until);
    if (this.matches(scope)) return observation(reply, this.pinned.threadId);
  }

  private allowed(): boolean {
    const now = this.current(),
      p = this.pinned;
    if (
      !now ||
      now.turnId !== p.turnId ||
      now.goalRevision !== p.goalRevision ||
      !unchanged(p.goal, now.goal) ||
      p.version !== reviewedVersion
    )
      return false;
    if (this.action.kind === "stop")
      return !!p.turnId && p.goalOwnsTurn && now.goalOwnsTurn && p.goal?.status === "active";
    if (now.pendingRequest || p.pendingRequest) return false;
    switch (this.action.kind) {
      case "set":
        return (
          p.turnId === null &&
          p.goal === null &&
          !!this.action.objective.trim() &&
          (this.action.tokenBudget === undefined || count(this.action.tokenBudget))
        );
      case "clear":
        return !!p.goal;
      case "pause":
        return p.goal?.status === "active";
      case "resume":
        return p.turnId === null && p.goal?.status === "paused";
      default:
        return false;
    }
  }

  private async mutate(until: number): Promise<Outcome["ack"]> {
    if (!this.allowed()) return;
    const before = await this.read(until);
    if (!this.allowed() || !unchanged(this.pinned.goal, before) || performance.now() >= until)
      return;
    const action = this.action;
    if (action.kind === "clear") {
      const reply = await this.request("thread/goal/clear", { origin: "user" }, until);
      const cleared = object(reply)?.cleared;
      if (typeof cleared !== "boolean") return "unknown";
      return cleared ? "accepted" : "refused";
    }
    const fields: Record<string, unknown> = { origin: "user" };
    if (action.kind === "set") {
      fields.objective = action.objective;
      if (action.tokenBudget !== undefined) fields.tokenBudget = action.tokenBudget;
    } else fields.status = action.kind === "resume" ? "active" : "paused";
    const reply = await this.request("thread/goal/set", fields, until);
    const after = observation(reply, this.pinned.threadId);
    if (!after || !this.current()) return "unknown";
    if (action.kind === "set") {
      if (
        after.objective !== action.objective ||
        (action.tokenBudget !== undefined && after.tokenBudget !== action.tokenBudget)
      )
        return "unknown";
    } else if (!before || !sameGoal(before, after) || after.status !== fields.status)
      return "unknown";
    return "accepted";
  }

  private async stop(half: number, end: number): Promise<Outcome> {
    const { turnId, goal, goalOwnsTurn, version, threadId } = this.pinned;
    const unknown: Outcome = { goal: undefined, turn: "unknown" };
    if (!turnId) return unknown;
    const track = goalOwnsTurn && goal?.status === "active" && version === reviewedVersion;
    if (track) await this.mutate(half);
    const now = this.current();
    if (!now) return unknown;
    if (now.turnId && now.turnId !== turnId) return { goal: undefined, turn: "successor" };
    // An RPC acknowledgement is not terminal evidence. Observe the two
    // effects independently, including a terminal arriving during pause.
    if (now.turnId === turnId) void this.request("turn/interrupt", { turnId }, end);
    const [readback, event] = await Promise.all([
      track ? this.read(end) : undefined,
      bounded(this.terminal, Math.max(0, end - performance.now()), this.signal),
    ]);
    const latest = this.current();
    if (!latest) return unknown;
    if (latest.turnId && latest.turnId !== turnId) return { goal: undefined, turn: "successor" };
    const result: Outcome = {
      goal: goal && readback && sameGoal(goal, readback) ? this.confirmed(readback) : undefined,
      turn: "unknown",
    };
    const terminal = object(event);
    if (latest.turnId !== null || terminal?.threadId !== threadId || terminal.turnId !== turnId)
      return result;
    if (terminal.status === "interrupted") result.turn = "interrupted";
    if (terminal.status === "completed" || terminal.status === "failed") result.turn = "ended";
    return result;
  }

  async run(timeoutMs: number): Promise<Outcome> {
    if (this.used || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return { goal: undefined };
    this.used = true;
    const start = performance.now(),
      end = start + timeoutMs,
      half = start + timeoutMs / 2;
    if (this.action.kind === "stop") return this.stop(half, end);
    if (!this.matches()) return { goal: undefined };
    if (this.action.kind === "read") {
      const goal = await this.read(end);
      return { goal: this.confirmed(goal) };
    }
    const ack = await this.mutate(half);
    if (!ack) return { goal: undefined };
    // Resume may already have launched another turn. Report only thread
    // evidence, without attributing that turn to this operation.
    const goal = await this.read(end, "thread");
    if (!this.current()) return { ack: "unknown", goal: undefined };
    return { ack, goal: this.confirmed(goal, "thread") };
  }
}
