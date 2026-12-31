import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { CodexDriver } from "../../../daemon/drivers/codex.js";
import type { CodexReadScope } from "../../../daemon/protocol.js";
import { fakeMachine, Recorder, testLaunch } from "./helpers.js";

const banner = "codex-cli 0.180.0-alpha.5.1";
async function setup(text = "hello", env: Record<string, string> = {}) {
  const machine = fakeMachine(["codex"], { FAKE_CODEX_BANNER: banner, ...env });
  const log = join(machine.dir, "goal-methods");
  const rec = new Recorder();
  const d = new CodexDriver({ env: { ...machine.env, FAKE_GOAL_LOG: log } }, rec.sink);
  onTestFinished(async () => {
    await d.stop();
    machine.remove();
  });
  const opts = {
    cwd: machine.dir,
    mode: "read-only" as const,
    conversationId: "chat",
    model: "gpt-fake",
    effort: "high",
  };
  await d.start({ ...opts, launch: testLaunch, initiator: "person", messageId: "m", text });
  if (text === "hello") await rec.turn(1);
  const session = rec.events.find((e) => e.type === "session");
  if (session?.type !== "session") throw Error("missing native thread");
  const scope: CodexReadScope = {
    ...opts,
    sessionId: session.sessionId,
    agent: "codex",
    turnId: text === "hello" ? null : "m",
    readConnectionId: "connection",
  } as const;
  const control = new AbortController();
  const read = (patch: Partial<typeof scope> = {}) =>
    d.readGoal(
      { ...scope, ...patch },
      { signal: control.signal, remaining: () => 5000, current: () => true },
    );
  const catalog = (patch: Partial<typeof scope> = {}) => d.commandHint({ ...scope, ...patch });
  return {
    d,
    rec,
    scope,
    read,
    catalog,
    control,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
  };
}

it.each(["hello", "hold"])(
  "only an explicit owner read can establish support on %s",
  async (text) => {
    const s = await setup(text);
    expect(s.catalog()?.observation).toEqual({ state: "unknown" });
    expect(s.calls()).toBe("");
    const proof = await s.read();
    expect(proof?.observation).toEqual({ state: "absent" });
    expect(proof?.current()).toBe(true);
    expect(s.catalog()?.observation).toEqual({
      state: "reported",
      source: "codex",
      controls: ["goal.read"],
    });
    expect(s.catalog()?.revision).toBe(proof?.revision);
    expect(s.catalog({ readConnectionId: "new" })?.observation).toEqual({ state: "unknown" });
    expect(s.calls()).toBe("thread/goal/get\n");
    await s.d.stop();
    expect(proof?.current()).toBe(false);
  },
);

it("does not publish the objective to the catalog or events", async () => {
  const s = await setup("hello", { FAKE_GOAL_PRESENT: "1" });
  const proof = await s.read();
  expect(proof?.observation).toMatchObject({ state: "present", objective: "Private example" });
  expect(JSON.stringify([s.catalog(), s.rec.events])).not.toContain("Private example");
  await s.d.send("hold", false, { messageId: "m2" });
  expect(proof?.current()).toBe(false);
  expect(await s.read()).toBeUndefined();
  expect(s.catalog({ turnId: "m2" })?.observation).toEqual({ state: "unknown" });
});

it.each(["thread/goal/updated", "thread/goal/cleared"])("drops the read on %s", async (method) => {
  const s = await setup("hello", { FAKE_GOAL_NOTIFY: method });
  expect(await s.read()).toBeUndefined();
  expect(s.catalog()?.observation).toEqual({ state: "unknown" });
});

it.each(["codex-cli 0.171.0", `${banner}+other`, `wrapper ${banner}`])(
  "declines unverified banner %s",
  async (value) => {
    const s = await setup("hello", { FAKE_CODEX_BANNER: value });
    expect(await s.read()).toBeUndefined();
    expect(s.calls()).toBe("");
  },
);

it("rejects wrong owner scope, mismatched active turn and abort before I/O", async () => {
  const s = await setup("hold");
  for (const key of [
    "sessionId",
    "agent",
    "conversationId",
    "turnId",
    "model",
    "effort",
    "cwd",
    "mode",
  ]) {
    expect(await s.read({ [key]: "wrong" }), key).toBeUndefined();
  }
  expect(await s.read({ turnId: null })).toBeUndefined();
  s.control.abort();
  expect(await s.read()).toBeUndefined();
  expect(s.calls()).toBe("");
});

it.each(["turn/started", "thread/started", "account/updated", "model/rerouted"])(
  "never adopts a changed native scope after %s",
  async (method) => {
    const s = await setup("hello", { FAKE_GOAL_NOTIFY: method });
    expect(await s.read()).toBeUndefined();
    expect(await s.read()).toBeUndefined();
    expect(s.calls()).toBe("thread/goal/get\n");
  },
);
it("does not read with a conflicting native working directory", async () => {
  const s = await setup("hello", { FAKE_THREAD_FIELDS: JSON.stringify({ cwd: "/elsewhere" }) });
  expect(await s.read()).toBeUndefined();
  expect(s.calls()).toBe("");
});

it("makes no call during an open approval", async () => {
  const s = await setup("ask please");
  await s.rec.next((e) => e.type === "request");
  expect(await s.read()).toBeUndefined();
  expect(s.catalog()).toBeUndefined();
  expect(s.calls()).toBe("");
});

it("discards a response after queued input even before the next turn starts", async () => {
  const s = await setup("hold");
  const response = s.read();
  await s.d.send("another", false, { messageId: "m2" });
  expect(await response).toBeUndefined();
  expect(await s.read()).toBeUndefined();
  expect(s.calls()).toBe("thread/goal/get\n");
});

it("does not issue a goal hint after losing owner authority during a read", async () => {
  const s = await setup();
  let valid = true;
  const pending = s.d.readGoal(s.scope, {
    signal: s.control.signal,
    current: () => valid,
    remaining: () => 5000,
  });
  valid = false;
  expect(await pending).toBeUndefined();
  expect(s.catalog()?.observation).toEqual({ state: "unknown" });
  expect(s.calls()).toBe("thread/goal/get\n");
});

it.each([
  { threadId: "foreign" },
  { turnId: "other" },
  { turn: { id: " ", status: "inProgress" } },
  { turn: { id: "turn_1", status: "inProgress", rootTurnId: "foreign" } },
])("refuses conflicting native acknowledgement %j", async (fields) => {
  const s = await setup("hold", { FAKE_TURN_OVERRIDES: JSON.stringify(fields) });
  expect(await s.read()).toBeUndefined();
  expect(s.calls()).toBe("");
});
it.each(["thread/started", "account/updated", "model/rerouted", "thread/settings/updated"])(
  "retains a startup conflict after idle on %s",
  async (method) => {
    const s = await setup("hello", { FAKE_START_NOTICE: method });
    expect(await s.read()).toBeUndefined();
    expect(s.calls()).toBe("");
  },
);
it("refuses an active read when the thread says idle before completion", async () => {
  const s = await setup("hold", { FAKE_GOAL_NOTIFY: "thread/status/changed" });
  expect(await s.read()).toBeUndefined();
  expect(await s.read()).toBeUndefined();
  expect(s.calls()).toBe("thread/goal/get\n");
});
it("keeps a declined read separate from work evidence", async () => {
  const s = await setup("hold", { FAKE_REJECT_GOAL: "1" });
  expect((await s.read())?.observation).toEqual({ state: "unknown" });
  expect((await s.read())?.observation).toEqual({ state: "unknown" });
  expect(s.d.observe()).toBe("running");
  expect(s.calls()).toBe("thread/goal/get\nthread/goal/get\n");
});

it("does not treat an ambiguous RPC envelope as explicit absence", async () => {
  const s = await setup("hello", { FAKE_MALFORMED_GOAL: "1" });
  expect(await s.read()).toBeUndefined();
  expect(s.catalog()).toBeUndefined();
});
it.each([{ attachedToThreadId: "another" }, { threadId: "foreign" }, { turns: [{ id: "other" }] }])(
  "rejects conflicting thread startup fields %j even after completion",
  async (fields) => {
    const s = await setup("hello", { FAKE_THREAD_FIELDS: JSON.stringify(fields) });
    expect(await s.read()).toBeUndefined();
    expect(s.calls()).toBe("");
  },
);
it("rejects an ambiguous thread status during startup", async () => {
  const s = await setup("hello", { FAKE_START_NOTICE: "thread/status/changed" });
  expect(await s.read()).toBeUndefined();
  expect(s.calls()).toBe("");
});

it("does not bind a completed native turn to the next message", async () => {
  const s = await setup("hello", {
    FAKE_TURN_OVERRIDES: JSON.stringify({ turn: { id: "turn_1", status: "inProgress" } }),
  });
  await s.d.send("hold", false, { messageId: "m2" });
  expect(await s.read({ turnId: "m2" })).toBeUndefined();
  expect(s.calls()).toBe("");
});
