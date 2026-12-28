import { describe, expect, it } from "vitest";
import { CodexReplyProof } from "../../../daemon/drivers/codex-reply-proof.js";

const thread = "thr_1";
const binding = { threadId: thread, turnId: "turn_1" };
const start = { turn: { id: binding.turnId, status: "inProgress", items: [] } };
const turn = { id: binding.turnId, status: "completed", error: null, items: [] };
const terminal = { threadId: thread, turn };
const item = { type: "agentMessage", id: "msg_1", text: "echo: 🐾" };
const reply = { ...binding, item };
const delta = { ...binding, itemId: item.id, delta: "echo: " };

function begin(ack: unknown = start) {
  const proof = new CodexReplyProof(thread, "1234abcd");
  proof.acknowledge(ack, thread);
  return proof;
}

function finish(proof: CodexReplyProof, params: unknown = terminal) {
  proof.observe("turn/completed", params, thread);
  return proof.take(thread);
}

describe("Codex first visible reply evidence", () => {
  it("matches the fake app-server stream and returns the driver ID once", () => {
    const proof = begin();
    proof.observe("item/agentMessage/delta", delta, thread);
    proof.observe("item/agentMessage/delta", { ...delta, delta: "🐾" }, thread);
    proof.observe("item/completed", reply, thread);
    expect(finish(proof)).toBe("1234abcd-msg_1");
    expect(finish(proof)).toBeUndefined();
  });

  it("uses only the first nonblank completed message across interleaved activity", () => {
    const proof = begin();
    const command = { type: "commandExecution", id: "cmd", aggregatedOutput: "private" };
    proof.observe("item/started", { ...binding, item: command }, thread);
    proof.observe("item/completed", { ...binding, item: command }, thread);
    proof.observe("item/completed", { ...binding, item: { ...item, text: "  " } }, thread);
    const first = { ...item, id: "msg/2" };
    proof.observe("item/started", { ...binding, item: { ...first, text: "" } }, thread);
    proof.observe("item/completed", { ...binding, item: first }, thread);
    proof.observe("item/completed", { ...binding, item: { ...item, id: "later" } }, thread);
    expect(finish(proof)).toBe("1234abcd-msg_2");
  });

  it.each([
    null,
    {},
    { turn: { id: "turn_1" } },
    { ...start, threadId: "foreign" },
    { turn: { ...start.turn, error: {} } },
    { turn: { ...start.turn, id: " " } },
    { turn: { ...start.turn, items: [item] } },
  ])("refuses a bad acknowledgment %#", (ack) => {
    const proof = begin(ack);
    proof.observe("item/completed", reply, thread);
    expect(finish(proof)).toBeUndefined();
  });

  it.each([start, null])("rejects a second acknowledgment %#", (ack) => {
    const proof = begin(ack);
    proof.acknowledge(start, thread);
    proof.observe("item/completed", reply, thread);
    expect(finish(proof)).toBeUndefined();
  });

  it.each([
    null,
    {},
    { turn },
    { ...terminal, threadId: "other" },
    { ...terminal, turnId: "other" },
    ...[
      {},
      { id: binding.turnId },
      { ...turn, id: "stale" },
      { ...turn, error: {} },
      { ...turn, items: [item] },
      { ...turn, incomplete: true },
      { ...turn, truncated: true },
      ...["failed", "interrupted", "cancelled", "inProgress"].map((status) => ({
        ...turn,
        status,
      })),
    ].map((turn) => ({ threadId: thread, turn })),
  ])("requires explicit matching success %#", (params) => {
    const proof = begin();
    proof.observe("item/completed", reply, thread);
    expect(finish(proof, params)).toBeUndefined();
    expect(finish(proof)).toBeUndefined();
  });

  it.each([
    null,
    {},
    { item },
    { ...reply, threadId: "other" },
    { ...reply, turnId: "old" },
    { ...reply, turnId: undefined },
    { ...reply, itemId: "other" },
    ...[
      null,
      {},
      Object.create(item),
      { ...item, id: "" },
      { ...item, text: 3 },
      { ...item, id: "bad", status: "inProgress" },
      { ...item, id: "bad", error: {} },
      { ...item, id: "bad", truncated: true },
      { ...item, id: "bad", turnId: "other" },
    ].map((item) => ({ ...binding, item })),
  ])("never borrows a later message after malformed or unbound input %#", (params) => {
    const proof = begin();
    proof.observe("item/completed", params, thread);
    proof.observe("item/completed", { ...binding, item: { ...item, id: "later" } }, thread);
    expect(finish(proof)).toBeUndefined();
  });

  it.each([
    ["error", { ...binding, willRetry: true }],
    ["error", { ...binding, willRetry: false }],
    ["item/started", { ...binding, item: { ...item, id: "later", text: "" } }],
    ["item/agentMessage/delta", { ...delta, itemId: "later" }],
    ["item/started", reply],
    ["item/agentMessage/delta", delta],
    ["item/agentMessage/delta", { ...delta, turnId: "old" }],
    ["item/completed", reply],
    ["turn/completed", terminal],
  ] as const)("discards overlapping, partial, duplicate or failed streams %#", (method, params) => {
    const proof = begin();
    proof.observe("item/completed", reply, thread);
    proof.observe(method, params, thread);
    expect(finish(proof)).toBeUndefined();
  });

  it.each([delta, { ...delta, itemId: "other" }, { ...delta, delta: null }])(
    "rejects incomplete streaming evidence %#",
    (params) => {
      const proof = begin();
      proof.observe("item/agentMessage/delta", params, thread);
      proof.observe("item/completed", reply, thread);
      expect(finish(proof)).toBeUndefined();
    },
  );

  it.each([
    ["a/b", "a_b"],
    ["x".repeat(120), "x".repeat(121)],
    ["x".repeat(111), "x".repeat(112)],
    ["a", "a"],
  ])("rejects reused or normalized IDs %#", (first, second) => {
    const proof = begin();
    for (const id of [first, second])
      proof.observe("item/completed", { ...binding, item: { ...item, id } }, thread);
    expect(finish(proof)).toBeUndefined();
  });

  it("checks the optional turn announcement without using it as acknowledgment", () => {
    const announced = { ...start, threadId: thread };
    const proof = new CodexReplyProof(thread, "1234abcd");
    proof.observe("turn/started", announced, thread);
    proof.acknowledge(start, thread);
    proof.observe("item/completed", reply, thread);
    expect(finish(proof)).toBe("1234abcd-msg_1");
    const stale = begin();
    stale.observe("turn/started", { ...announced, turn: { ...start.turn, id: "old" } }, thread);
    stale.observe("item/completed", reply, thread);
    expect(finish(stale)).toBeUndefined();
  });

  it("abandons an unfinished activity or overflowing item history", () => {
    const unfinished = begin();
    unfinished.observe(
      "item/started",
      { ...binding, item: { id: "cmd", type: "commandExecution" } },
      thread,
    );
    unfinished.observe("item/completed", reply, thread);
    expect(finish(unfinished)).toBeUndefined();
    const overflow = begin();
    for (let i = 0; i < 257; i++)
      overflow.observe("item/completed", { ...binding, item: { ...item, id: String(i) } }, thread);
    expect(finish(overflow)).toBeUndefined();
  });

  it("cannot restore a discarded turn on steer, cancellation, retry or process reset", () => {
    const proof = new CodexReplyProof(thread, "1234abcd");
    proof.discard();
    proof.acknowledge(start, thread);
    proof.observe("item/completed", reply, thread);
    expect(finish(proof)).toBeUndefined();
    const next = begin();
    next.observe("item/completed", reply, thread);
    next.discard();
    expect(finish(next)).toBeUndefined();
    expect(finish(begin())).toBeUndefined();
  });

  it("cannot attribute notifications before acknowledgment or after a thread change", () => {
    const unbound = new CodexReplyProof(undefined, "1234abcd");
    unbound.acknowledge(start, thread);
    unbound.observe("item/completed", reply, thread);
    expect(finish(unbound)).toBeUndefined();
    const early = new CodexReplyProof(thread, "1234abcd");
    early.observe("item/completed", { ...binding, item: { ...item, id: "early" } }, thread);
    early.acknowledge(start, thread);
    early.observe("item/completed", reply, thread);
    expect(finish(early)).toBeUndefined();
    const changed = begin();
    changed.observe("item/completed", reply, "other");
    expect(finish(changed)).toBeUndefined();
    const pending = begin();
    pending.observe("item/completed", reply, thread);
    expect(pending.take(thread)).toBeUndefined();
    expect(finish(pending)).toBeUndefined();
  });
});
