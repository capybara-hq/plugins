import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CodexGoalOperation,
  type GoalAction,
  type GoalBinding,
} from "../../../daemon/drivers/codex-goal.js";

const threadId = "thread";
const active = {
  threadId,
  objective: "Review changes",
  status: "active",
  tokenBudget: 600,
  createdAt: 1,
  updatedAt: 2,
  timeUsedSeconds: 3,
  tokensUsed: 4,
} as const;
const paused = { ...active, status: "paused" } as const;
const get = ["thread/goal/get", { threadId }];
const pause = ["thread/goal/set", { threadId, origin: "user", status: "paused" }];
const interrupt = ["turn/interrupt", { threadId, turnId: "one" }];

function deferred() {
  let resolve!: (reply: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function setup(initial: Partial<GoalBinding> = {}) {
  const calls: unknown[] = [];
  const replies: unknown[] = [];
  const terminal = deferred();
  const peer = {
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  const live: GoalBinding = {
    peer,
    generation: 1,
    goalRevision: 1,
    threadId,
    version: "0.180.0-alpha.5.1",
    turnId: null,
    goal: active,
    goalOwnsTurn: true,
    ownerAction: true,
    pendingRequest: false,
    ...initial,
  };
  const controller = new AbortController();
  const bind = (action: GoalAction) =>
    new CodexGoalOperation(action, () => live, controller.signal, terminal.promise);
  const run = (action: GoalAction) => bind(action).run(100);
  const stop = () => run({ kind: "stop" });
  function finish(status = "interrupted") {
    live.turnId = null;
    terminal.resolve({ threadId, turnId: "one", status });
  }
  return { bind, run, stop, finish, live, calls, replies, controller, terminal };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it.each([
  null,
  undefined,
  {},
  [],
  { goal: undefined },
  { goal: { status: "active" } },
  { goal: { ...active, status: "future" } },
  { goal: { ...active, threadId: "other" } },
  { goal: { ...active, tokensUsed: -1 } },
  { goal: { ...active, tokenBudget: "12" } },
])("rejects a malformed goal response %#", async (reply) => {
  const s = setup();
  s.replies.push(reply);
  expect(await s.run({ kind: "read" })).toEqual({ goal: undefined });
  expect(s.calls).toEqual([get]);
});

it("keeps absence and valid observations distinct from authority", async () => {
  const s = setup({ ownerAction: false });
  s.replies.push({ goal: null }, { goal: active });
  expect(await s.run({ kind: "read" })).toEqual({ goal: null });
  expect(await s.run({ kind: "read" })).toEqual({ goal: active });
  await s.run({ kind: "pause" });
  expect(s.calls).toEqual([get, get]);
});

it("sets only a new objective with explicit user provenance", async () => {
  const s = setup({ goal: null });
  s.replies.push({ goal: null }, { goal: active }, { goal: active });
  expect(await s.run({ kind: "set", objective: active.objective })).toEqual({
    ack: "accepted",
    goal: active,
  });
  expect(s.calls).toEqual([
    get,
    ["thread/goal/set", { threadId, origin: "user", objective: active.objective }],
    get,
  ]);
});

it("never clears to replace an objective or acts on a replaced observation", async () => {
  const s = setup();
  await s.run({ kind: "set", objective: "Change" });
  expect(s.calls).toEqual([]);
  s.replies.push({ goal: { ...active, objective: "Change" } });
  await s.run({ kind: "pause" });
  expect(s.calls).toEqual([get]);
});

it("manually resumes a paused goal without prompting or rewriting its budget", async () => {
  const s = setup({ goal: paused });
  s.replies.push({ goal: paused }, { goal: active }, { goal: active });
  expect(await s.run({ kind: "resume" })).toEqual({ goal: active, ack: "accepted" });
  expect(s.calls).toEqual([
    get,
    ["thread/goal/set", { threadId, origin: "user", status: "active" }],
    get,
  ]);
});

it.each(["blocked", "usageLimited", "budgetLimited", "complete"] as const)(
  "preserves %s",
  async (status) => {
    const goal = { ...active, status };
    const s = setup({ goal });
    s.replies.push({ goal });
    expect(await s.run({ kind: "read" })).toEqual({ goal });
    await s.run({ kind: "resume" });
    expect(s.calls).toEqual([get]);
  },
);

it.each([
  [true, "accepted"],
  [false, "refused"],
  [1, "unknown"],
])("requires a boolean clear result %#", async (cleared, ack) => {
  const s = setup();
  s.replies.push({ goal: active }, { cleared }, { goal: null });
  expect(await s.run({ kind: "clear" })).toEqual({ goal: null, ack });
  expect(s.calls).toEqual([get, ["thread/goal/clear", { threadId, origin: "user" }], get]);
});

it.each([
  { generation: 2 },
  { threadId: "other" },
  { turnId: "next" },
  { goal: paused },
  { pendingRequest: true },
  { ownerAction: false },
])("checks the live binding after a preflight read %#", async (change) => {
  const s = setup();
  const read = deferred();
  s.replies.push(read.promise);
  const result = s.run({ kind: "pause" });
  Object.assign(s.live, change);
  read.resolve({ goal: active });
  await result;
  expect(s.calls).toEqual([get]);
});

it("pins the binding at creation and refuses canceled work", async () => {
  const s = setup();
  const op = s.bind({ kind: "pause" });
  s.live.generation++;
  await op.run(100);
  s.controller.abort();
  await s.stop();
  await s.run({ kind: "pause" });
  expect(s.calls).toEqual([]);
});

it.each([new Error("lost"), {}, { goal: active }, { goal: { ...paused, tokenBudget: null } }])(
  "reconciles ambiguous results exactly once %#",
  async (reply) => {
    const s = setup();
    s.replies.push({ goal: active }, reply, { goal: paused });
    const op = s.bind({ kind: "pause" });
    expect(await op.run(100)).toEqual({ ack: "unknown", goal: paused });
    await op.run(100);
    expect(s.calls).toEqual([get, pause, get]);
  },
);

it("does not let late or duplicate replies settle a newer read", async () => {
  const s = setup();
  const old = deferred(),
    fresh = deferred();
  s.replies.push(old.promise, fresh.promise);
  const first = s.run({ kind: "read" });
  await vi.advanceTimersByTimeAsync(100);
  expect(await first).toEqual({ goal: undefined });
  const next = s.run({ kind: "read" });
  old.resolve({ goal: paused });
  old.resolve({ goal: null });
  fresh.resolve({ goal: active });
  expect(await next).toEqual({ goal: active });
});

it("interrupts an ordinary turn without requiring goal support", async () => {
  const s = setup({ version: "0.179", turnId: "one" });
  s.replies.push({});
  await s.run({ kind: "read" });
  const result = s.stop();
  s.finish();
  expect(await result).toEqual({ turn: "interrupted", goal: undefined });
  expect(s.calls).toEqual([interrupt]);
});

it("leaves an existing approval alone while stopping", async () => {
  const s = setup({ pendingRequest: true, turnId: "one" });
  s.replies.push({ goal: active }, { goal: paused }, {}, { goal: paused });
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(s.calls).toEqual([get, pause, interrupt, get]);
  s.finish();
  expect(await result).toEqual({ goal: paused, turn: "interrupted" });
  expect(s.live.pendingRequest).toBe(true);
});

it.each(["completed", "interrupted"])(
  "honors a turn %s before pause acknowledgement",
  async (status) => {
    const s = setup({ turnId: "one" });
    const ack = deferred();
    s.replies.push({ goal: active }, ack.promise, { goal: paused });
    const result = s.stop();
    await vi.advanceTimersByTimeAsync(0);
    s.finish(status);
    ack.resolve({ goal: paused });
    expect(await result).toEqual({
      goal: paused,
      turn: status === "completed" ? "ended" : "interrupted",
    });
    expect(s.calls).toEqual([get, pause, get]);
  },
);

it("reserves time for interrupt even if pause never resolves", async () => {
  const s = setup({ turnId: "one" });
  s.replies.push({ goal: active }, deferred().promise, {}, { goal: active });
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(50);
  expect(s.calls).toEqual([get, pause, interrupt, get]);
  s.finish();
  expect(await result).toEqual({ goal: active, turn: "interrupted" });
});

it("does not mistake an interrupt acknowledgement for termination", async () => {
  const s = setup({ turnId: "one" });
  s.replies.push({ goal: active }, { goal: paused }, {}, { goal: paused });
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(100);
  expect(await result).toEqual({ goal: paused, turn: "unknown" });
});

it.each([
  null,
  { ...paused, objective: "other" },
  { ...paused, createdAt: 10 },
  { ...paused, tokenBudget: 77 },
])("reports missing or changed goal as unknown %#", async (goal) => {
  const s = setup({ turnId: "one" });
  s.replies.push({ goal: active }, { goal: paused }, {}, { goal });
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(0);
  s.finish();
  expect(await result).toEqual({ goal: undefined, turn: "interrupted" });
});

it("interrupts even if the goal read fails", async () => {
  const s = setup({ turnId: "one" });
  s.replies.push(new Error("lost"), {}, {});
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(0);
  s.finish();
  expect(await result).toEqual({ goal: undefined, turn: "interrupted" });
  expect(s.calls).toEqual([get, interrupt, get]);
});

it.each([{ turnId: "new" }, { generation: 5 }, { threadId: "other" }])(
  "never interrupts a successor while pausing %#",
  async (change) => {
    const s = setup({ turnId: "one" });
    const ack = deferred();
    s.replies.push({ goal: active }, ack.promise);
    const result = s.stop();
    await vi.advanceTimersByTimeAsync(0);
    Object.assign(s.live, change);
    ack.resolve({ goal: paused });
    expect(await result).toEqual({
      goal: undefined,
      turn: change.turnId ? "successor" : "unknown",
    });
    expect(s.calls).toEqual([get, pause]);
  },
);

it("reports a new turn even after seeing the pinned terminal", async () => {
  const s = setup({ turnId: "one" });
  const read = deferred();
  s.replies.push({ goal: active }, { goal: paused }, {}, read.promise);
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(0);
  s.finish();
  s.live.turnId = "two";
  read.resolve({ goal: paused });
  expect(await result).toEqual({ goal: undefined, turn: "successor" });
  expect(s.calls).toEqual([get, pause, interrupt, get]);
});

it("does not use stop to pause an idle goal or an unrelated turn", async () => {
  const s = setup();
  await s.stop();
  expect(s.calls).toEqual([]);
  const other = setup({ turnId: "one", goal: null });
  const result = other.stop();
  other.finish();
  await result;
  expect(other.calls).toEqual([interrupt]);
});

it("discards stale pause readback when the goal changes before the terminal", async () => {
  const s = setup({ turnId: "one" });
  s.replies.push({ goal: active }, { goal: paused }, {}, { goal: paused });
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(0);
  s.live.goal = { ...active, objective: "Replacement" };
  s.finish();
  expect(await result).toEqual({ goal: undefined, turn: "interrupted" });
});

it("refuses resume with an outstanding approval", async () => {
  const s = setup({ goal: paused, pendingRequest: true });
  await s.run({ kind: "resume" });
  expect(s.calls).toEqual([]);
});

it("ignores a terminal for another turn", async () => {
  const s = setup({ turnId: "one", goalOwnsTurn: false });
  const result = s.stop();
  s.live.turnId = null;
  s.terminal.resolve({ turnId: "other", threadId, status: "interrupted" });
  expect(await result).toEqual({ goal: undefined, turn: "unknown" });
  expect(s.calls).toEqual([interrupt]);
});

it("refuses an unsupported version even for a pinned owner action", async () => {
  const s = setup({ version: "0.180.0-alpha.5.2" });
  await s.run({ kind: "clear" });
  expect(s.calls).toEqual([]);
});

it("does not attribute a late mutation response to a replacement process", async () => {
  const s = setup();
  const reply = deferred();
  s.replies.push({ goal: active }, reply.promise);
  const result = s.run({ kind: "pause" });
  await vi.advanceTimersByTimeAsync(0);
  s.live.generation++;
  reply.resolve({ goal: paused });
  expect(await result).toEqual({ ack: "unknown", goal: undefined });
  expect(s.calls).toEqual([get, pause]);
});

it("observes terminal rejection while pause is still stalled", async () => {
  const s = setup({ turnId: "one" });
  s.replies.push({ goal: active }, deferred().promise, {}, { goal: paused });
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(s.calls).toEqual([get, pause]);
  s.terminal.resolve(Promise.reject(new Error("Terminal stream closed")));
  await vi.advanceTimersByTimeAsync(50);
  expect(await result).toEqual({ goal: paused, turn: "unknown" });
  expect(s.calls).toEqual([get, pause, interrupt, get]);
});

it.each([{ tokensUsed: 5 }, { timeUsedSeconds: 4 }])(
  "discards a pause overtaken by usage at the same timestamp %#",
  async (usage) => {
    const s = setup({ turnId: "one" });
    s.replies.push({ goal: active }, { goal: paused }, {}, { goal: paused });
    const result = s.stop();
    await vi.advanceTimersByTimeAsync(0);
    s.live.goal = { ...active, ...usage };
    s.finish();
    expect(await result).toEqual({ goal: undefined, turn: "interrupted" });
  },
);

it.each(["received", "lost"])(
  "reconciles resume on the same thread when a new turn precedes a %s reply",
  async (delivery) => {
    const s = setup({ goal: paused });
    const reply = deferred();
    s.replies.push({ goal: paused }, reply.promise, { goal: active });
    const result = s.run({ kind: "resume" });
    await vi.advanceTimersByTimeAsync(0);
    s.live.turnId = "next";
    if (delivery === "received") reply.resolve({ goal: active });
    else await vi.advanceTimersByTimeAsync(50);
    expect(await result).toEqual({
      ack: delivery === "received" ? "accepted" : "unknown",
      goal: active,
    });
    expect(s.calls).toEqual([
      get,
      ["thread/goal/set", { threadId, origin: "user", status: "active" }],
      get,
    ]);
  },
);

it("rejects a stale pause when reactivation restores identical values before the terminal", async () => {
  const s = setup({ turnId: "one" });
  s.replies.push({ goal: active }, { goal: paused }, {}, { goal: paused });
  const result = s.stop();
  await vi.advanceTimersByTimeAsync(0);
  s.live.goal = paused;
  s.live.goalRevision++;
  s.live.goal = active;
  s.live.goalRevision++;
  s.finish();
  expect(await result).toEqual({ goal: undefined, turn: "interrupted" });
});
