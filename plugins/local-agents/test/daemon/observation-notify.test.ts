import { randomUUID } from "node:crypto";
import { externalReviewDigest } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  AgentRegistry,
  Driver,
  DriverObservation,
  DriverSessionOptions,
  DriverSink,
} from "../../daemon/protocol.js";
import {
  admittedRequest,
  removeDir,
  startTestDaemon,
  type TestDaemon,
  turnEnded,
} from "./helpers.js";

let d: TestDaemon;
let status: DriverObservation | undefined;
let sink: DriverSink;
let launch: NonNullable<DriverSessionOptions["launch"]>;
const observed = vi.fn(() => status);
const changed = vi.fn((tree: string, read: () => DriverObservation | undefined) => [tree, read()]);
const driver: Driver = {
  observe: observed,
  async start(opts) {
    opts.checkTurn?.();
    if (!opts.launch) throw Error("missing admission");
    launch = opts.launch;
  },
  async answer() {
    return true;
  },
  async send() {},
  async stop() {},
  async resume() {
    return false;
  },
};
const registry: AgentRegistry = {
  async detect() {
    throw Error("unexpected scan");
  },
  async usage() {
    throw Error("unexpected usage");
  },
  create(_kind, emit) {
    sink = emit;
    return driver;
  },
};
const verified = new Set(["claude"] as const);
const tree = randomUUID();

beforeEach(async () => {
  status = undefined;
  observed.mockClear();
  changed.mockClear();
  d = await startTestDaemon({ registry });
});
afterEach(async () => {
  await d.stop();
  removeDir(d.stateDir);
});
async function start(id = tree) {
  expect(
    await admittedRequest(
      d.socketPath,
      {
        op: "start",
        conversationId: "c",
        messageId: "m",
        kind: "claude",
        cwd: process.cwd(),
        text: "hold",
      },
      id,
    ),
  ).toEqual({ ok: true });
}
function confirm(state: DriverObservation) {
  status = state;
  launch.observationChanged?.();
}
const REVIEW_TEXT = "Tool: read\nPath: /repo/file.ts\nOptions:\n- allow [once]: Allow read once";
const REVIEW_DIGEST = externalReviewDigest(REVIEW_TEXT);

function request() {
  sink(
    {
      type: "request",
      purpose: "approval",
      requestId: "q",
      title: "read?",
      options: [{ id: "allow", label: { en: "Allow", zh: "允许" }, decision: "allow" }],
      review: {
        complete: true,
        text: REVIEW_TEXT,
        reason: null,
        digest: REVIEW_DIGEST,
        missing: [],
        scopes: { allow: "once" },
      },
    },
    "m",
  );
  return d.events.next((b) => b.state === "waiting");
}

it("targets the admitted tree across a decision, answer, idle and exit without observing output", async () => {
  d.daemon.sessions.watchObservations("placement", changed, verified);
  await start();
  confirm("running");
  expect(changed).toHaveReturnedWith([tree, "running"]);
  for (let i = 0; i < 30; i++) {
    sink({ type: "delta", messageId: "msg", text: String(i) }, "m");
    sink({ type: "activity", activityId: String(i), title: "work", status: "running" }, "m");
  }
  await request();
  expect(changed).toHaveBeenCalledTimes(2);
  expect(changed).toHaveLastReturnedWith([tree, undefined]);
  expect(
    await admittedRequest(d.socketPath, {
      op: "answer",
      conversationId: "c",
      requestId: "q",
      optionId: "allow",
      digest: REVIEW_DIGEST,
      expiresAt: Date.now() + 60_000,
    }),
  ).toEqual({ ok: true });
  expect(changed).toHaveLastReturnedWith([tree, "running"]);
  confirm("idle");
  sink({ type: "turn", state: "ended" }, "m");
  await d.events.next(turnEnded("c"));
  expect(changed).toHaveLastReturnedWith([tree, "idle"]);
  launch.exited("exited");
  expect(changed).toHaveLastReturnedWith([tree, undefined]);
  expect(changed).toHaveBeenCalledTimes(5);
  expect(observed).toHaveBeenCalledTimes(3);
});

it("withdraws on stop, ignores stale callbacks and fences a closing session", async () => {
  const sessions = d.daemon.sessions;
  sessions.watchObservations("placement", changed, verified);
  await start();
  confirm("running");
  const old = launch;
  await sessions.control({
    kind: "stopTree",
    treeId: tree,
    placementId: "placement",
    service: "local-agents.agents",
  });
  expect(changed).toHaveLastReturnedWith([tree, undefined]);
  await admittedRequest(d.socketPath, { op: "delete", conversationId: "c" });
  const replacement = randomUUID();
  await start(replacement);
  confirm("running");
  old.observationChanged?.();
  expect(changed).toHaveBeenCalledTimes(3);
  expect(changed).toHaveLastReturnedWith([replacement, "running"]);
  sessions.invalidateDispatch();
  confirm("idle");
  expect(changed).toHaveBeenCalledTimes(3);
});

it("leaves unverified drivers disabled even with a channel", async () => {
  d.daemon.sessions.watchObservations("placement", changed);
  await start();
  confirm("running");
  expect(changed).not.toHaveBeenCalled();
  expect(observed).not.toHaveBeenCalled();
  expect(launch.observationChanged).toBeUndefined();
});

it("ignores signals for another placement", async () => {
  d.daemon.sessions.watchObservations("other", changed, verified);
  await start();
  confirm("running");
  expect(changed).not.toHaveBeenCalled();
  expect(observed).not.toHaveBeenCalled();
});

it("isolates a failed sample and a broken channel from the turn and stop", async () => {
  d.daemon.sessions.watchObservations("placement", changed, verified);
  await start();
  observed.mockImplementationOnce(() => {
    throw Error("broken sample");
  });
  confirm("running");
  expect(changed).toHaveLastReturnedWith([tree, undefined]);
  changed.mockImplementationOnce(() => {
    throw Error("observer closed");
  });
  expect(() => confirm("idle")).not.toThrow();
  expect(changed).toHaveBeenCalledTimes(2);
  sink({ type: "turn", state: "ended" }, "m");
  await d.events.next(turnEnded("c"));
  expect(await admittedRequest(d.socketPath, { op: "stop", conversationId: "c" })).toEqual({
    ok: true,
  });
});

it("does not admit a late permission request without a turn after withdrawing idle", async () => {
  d.daemon.sessions.watchObservations("placement", changed, verified);
  await start();
  confirm("idle");
  sink({ type: "turn", state: "ended" }, "m");
  await d.events.next(turnEnded("c"));
  status = undefined;
  launch.observationChanged?.();
  sink({
    type: "request",
    requestId: "q",
    title: "read?",
    options: [{ id: "allow", label: { en: "Allow", zh: "允许" }, decision: "allow" }],
  });
  const answer = vi.spyOn(driver, "answer");
  try {
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c",
        requestId: "q",
        optionId: "allow",
      }),
    ).toMatchObject({ ok: false });
    expect(answer).not.toHaveBeenCalled();
    expect(d.events.bodies.some((body) => body.state === "waiting")).toBe(false);
    expect(changed.mock.results.map((r) => r.value)).toEqual([
      [tree, "idle"],
      [tree, undefined],
    ]);
  } finally {
    answer.mockRestore();
  }
});
