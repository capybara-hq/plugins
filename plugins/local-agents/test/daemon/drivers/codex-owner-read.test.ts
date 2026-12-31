import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readCodexGoal } from "../../../daemon/drivers/codex-goal.js";

const goal = {
  threadId: "thread",
  objective: "Read the plan",
  status: "active",
  createdAt: 1,
  updatedAt: 2,
  timeUsedSeconds: 5,
  tokensUsed: 9,
};

function fixture(reply: unknown) {
  const controller = new AbortController();
  let current = true;
  const request = vi.fn(async () => reply);
  const source = {
    peer: { request },
    version: "0.180.0-alpha.5.1",
    threadId: goal.threadId,
    current: () => current,
  };
  const read = (left = () => 50) => readCodexGoal(source, controller.signal, left);
  return {
    controller,
    request,
    source,
    read,
    retire: () => {
      current = false;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it.each([undefined, null, 40])(
  "projects only owner-visible fields for budget %s",
  async (tokenBudget) => {
    const s = fixture({ goal: { ...goal, tokenBudget } });
    const result = await s.read();
    expect(result?.observation).toStrictEqual({
      state: "present",
      status: goal.status,
      objective: goal.objective,
      timeUsedSeconds: 5,
      tokensUsed: 9,
      ...(tokenBudget && { tokenBudget }),
    });
    expect(result?.revision).toBeTruthy();
    expect(result?.current()).toBe(true);
    s.retire();
    expect(result?.current()).toBe(false);
    expect(s.request.mock.calls).toEqual([["thread/goal/get", { threadId: goal.threadId }, 50]]);
  },
);

it("only accepts an explicit null goal as absence", async () => {
  const s = fixture({ goal: null });
  const result = await s.read();
  expect(result?.observation).toEqual({ state: "absent" });
  expect(result?.revision).toBeTruthy();
});

it.each([
  {},
  null,
  { goal: undefined },
  { goal: { ...goal, tokenBudget: 0 } },
  { goal: { ...goal, threadId: "other" } },
  { goal: { ...goal, objective: "a".repeat(4097) } },
  { goal: { ...goal, objective: "a\u0000b" } },
  { goal: { ...goal, tokensUsed: -1 } },
])("withholds capability evidence on invalid response %#", async (reply) => {
  const result = await fixture(reply).read();
  expect(result?.observation).toEqual({ state: "unknown" });
  expect(result?.revision).toBeNull();
});

it("does not send to an unsupported, invalidated or cancelled binding", async () => {
  for (const reason of ["version", "retired", "cancelled", "expired"]) {
    const s = fixture({ goal });
    if (reason === "version") s.source.version = "0.180.0";
    if (reason === "retired") s.retire();
    if (reason === "cancelled") s.controller.abort();
    await s.read(() => (reason === "expired" ? 0 : 50));
    expect(s.request).not.toHaveBeenCalled();
  }
});

it("invalidates a pending read even when the replacement reports the same goal", async () => {
  const s = fixture({ goal });
  const pending = s.read();
  s.retire();
  expect(await pending).toBeUndefined();
  expect(s.request).toHaveBeenCalledOnce();
});

it("drops late replies and refuses an exhausted deadline", async () => {
  const s = fixture(new Promise(() => {}));
  const pending = s.read();
  await vi.advanceTimersByTimeAsync(50);
  expect(await pending).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["peer", "thread", "abort", "deadline"])(
  "withdraws a proof on %s change",
  async (reason) => {
    const s = fixture({ goal });
    const proof = await s.read();
    expect(proof?.current()).toBe(true);
    if (reason === "peer") s.source.peer = { request: vi.fn(async () => ({})) };
    if (reason === "thread") s.source.threadId = "replacement";
    if (reason === "abort") s.controller.abort();
    if (reason === "deadline") await vi.advanceTimersByTimeAsync(50);
    expect(proof?.current()).toBe(false);
  },
);

it("does not convert remote errors or inherited values into absence", async () => {
  const s = fixture(Object.create({ goal: null }));
  expect((await s.read())?.observation).toEqual({ state: "unknown" });
  s.request.mockRejectedValueOnce(new Error("private provider detail"));
  expect((await s.read())?.observation).toEqual({ state: "unknown" });
});

it("drops a pending request on abort without waiting for the peer", async () => {
  const s = fixture(new Promise(() => {}));
  const pending = s.read();
  s.controller.abort();
  expect(await pending).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a shorter upstream budget even if a later check reports more time", async () => {
  const s = fixture({ goal });
  let ms = 50;
  const proof = await s.read(() => ms);
  expect(proof?.current()).toBe(true);
  ms = 3;
  expect(proof?.current()).toBe(true);
  ms = 50;
  await vi.advanceTimersByTimeAsync(3);
  expect(proof?.current()).toBe(false);
});

it.each([NaN, Infinity, 0.5, -1, 5001])("does not send on invalid budget %s", async (ms) => {
  const s = fixture({ goal });
  expect(await s.read(() => ms)).toBeUndefined();
  expect(s.request).not.toHaveBeenCalled();
});

it.each(["active", "paused", "complete", "blocked", "usageLimited", "budgetLimited"])(
  "keeps %s as a distinct status",
  async (status) => {
    const result = await fixture({ goal: { ...goal, status } }).read();
    expect(result?.observation).toMatchObject({ state: "present", status });
  },
);
