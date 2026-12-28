import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { descriptors } from "../../../daemon/agents/index.js";
import { AcpDriver } from "../../../daemon/drivers/acp.js";
import { JsonRpcPeer } from "../../../daemon/drivers/process.js";
import { fakeMachine, isRequest, Recorder, testLaunch } from "./helpers.js";

type Kind = keyof typeof descriptors;
type Json = Record<string, unknown>;
type Handlers = ConstructorParameters<typeof JsonRpcPeer>[1];

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0)) await stop();
});

function report(name: string) {
  return {
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name, description: "Usage", input: { hint: "" } }],
  };
}

// Keep the real JSON-RPC transport and isolated fake process. Deliver additional
// notifications at precise wire boundaries without timers or changes to shared fakes.
function open(kind: Kind, cfg: Json = {}) {
  const machine = fakeMachine([kind], { FAKE_ACP: JSON.stringify(cfg) });
  const rec = new Recorder();
  const driver = new AcpDriver(descriptors[kind], { env: machine.env }, rec.sink);
  cleanup.push(async () => {
    await driver.stop();
    machine.remove();
  });
  const launch = {
    ...testLaunch,
    persist: vi.fn(async () => {}),
    record: vi.fn(),
    exited: vi.fn(),
  };
  const opts = {
    cwd: machine.dir,
    storedCwd: machine.dir,
    conversationId: "thread",
    initiator: "person" as const,
    messageId: "m1",
    text: "hello",
    launch,
  };
  let hooks: Handlers;
  let sid = "abc";
  function notify(update: Json, sessionId = sid, method = "session/update") {
    hooks.onNotification(method, { sessionId, update });
  }
  const methods: string[] = [];
  const request = JsonRpcPeer.prototype.request;
  const boundary = {
    beforeOpen: () => {},
    afterOpen: () => {},
    prompt: () => {},
  };
  vi.spyOn(JsonRpcPeer.prototype, "request").mockImplementation(function (
    this: JsonRpcPeer,
    method,
    params,
    timeout,
    onResult,
  ) {
    methods.push(method);
    hooks = (this as unknown as { handlers: Handlers }).handlers;
    if (method === "session/prompt") boundary.prompt();
    const opening =
      method === "session/new" || method === "session/resume" || method === "session/load";
    if (opening) boundary.beforeOpen();
    return request.call(this, method, params, timeout, (value) => {
      onResult?.(value);
      if (opening) {
        sid = (value as { sessionId?: string }).sessionId ?? sid;
        boundary.afterOpen();
      }
    });
  });
  return { driver, rec, opts, notify, methods, boundary, launch, hooks: () => hooks };
}

it.each(["agy", "qwen", "kimi", "copilot"] as const)(
  "keeps %s command observations outside the transcript and accepts idle updates",
  async (kind) => {
    const { driver, rec, opts, boundary, notify, methods, launch } = open(kind);
    boundary.prompt = () => notify(report(kind));
    await driver.start(opts);
    expect(await rec.turn(1)).toMatchObject({ state: "ended" });
    expect(driver.commandSnapshot()).toEqual({
      source: "acp",
      commands: [{ name: kind, description: "Usage", acceptsInput: true, hint: "" }],
    });
    const events = structuredClone(rec.events);
    const before = methods.slice();
    notify(report("foreign"), "another");
    notify(report("ignored"), undefined, "wrong");
    expect(driver.commandSnapshot()?.commands[0]?.name).toBe(kind);
    notify(report("idle"));
    expect(driver.commandSnapshot()?.commands[0]?.name).toBe("idle");
    notify({ sessionUpdate: "available_commands_update", availableCommands: [] });
    expect(driver.commandSnapshot()?.commands).toEqual([]);
    notify(report("malformed name"));
    expect(driver.commandSnapshot()).toBeUndefined();
    expect(rec.events).toEqual(events);
    expect(JSON.stringify(rec.events)).not.toContain("Usage");
    expect(JSON.stringify(launch.persist.mock.calls)).not.toContain("Usage");
    expect(methods).toEqual(before);
    expect(methods.filter((m) => m === "session/prompt")).toHaveLength(1);
    expect(launch.record).toHaveBeenCalledTimes(1);
  },
);

it.each(["matching", "foreign", "newer", "scope-change"] as const)(
  "binds early metadata only after successful open (%s)",
  async (scenario) => {
    const { driver, rec, opts, notify, boundary } = open("qwen");
    boundary.beforeOpen = () => {
      notify(report("early"), scenario === "foreign" ? "other" : "abc");
      notify({ sessionUpdate: "current_mode_update", currentModeId: "plan" }, "foreign");
      if (scenario === "scope-change")
        notify({ sessionUpdate: "config_option_update", configOptions: [] });
      expect(driver.commandSnapshot()).toBeUndefined();
    };
    boundary.afterOpen = () => {
      if (scenario === "newer") notify(report("later"));
      expect(driver.commandSnapshot()).toBeUndefined();
    };
    await driver.start(opts);
    await rec.turn(1);
    const expected = {
      matching: "early",
      foreign: undefined,
      newer: "later",
      "scope-change": undefined,
    };
    expect(driver.commandSnapshot()?.commands[0]?.name).toBe(expected[scenario]);
  },
);

it("keeps a pending permission decision intact while commands change", async () => {
  const { driver, rec, opts, notify } = open("qwen");
  await driver.start({ ...opts, text: "ask" });
  const request = await rec.next(isRequest);
  const before = structuredClone(rec.events);
  notify(report("help"));
  expect(driver.commandSnapshot()?.commands[0]?.name).toBe("help");
  expect(rec.events).toEqual(before);
  const option = request.options.find((o) => o.decision === "allow");
  expect(option).toBeDefined();
  expect(await driver.answer(request.requestId, option?.id ?? "")).toBe(true);
  expect(await rec.turn(1)).toMatchObject({ state: "ended" });
  expect(rec.events.filter(isRequest)).toHaveLength(1);
});

it("retires a failed resume's staged list and drops late notifications", async () => {
  const { driver, opts, boundary, notify, methods } = open("qwen", { fail: "session/resume" });
  boundary.beforeOpen = () => notify(report("staged"));
  await expect(driver.resume("abc", opts)).rejects.toThrow("missing");
  notify(report("late"));
  expect(driver.commandSnapshot()).toBeUndefined();
  expect(methods).toEqual(["initialize", "session/resume"]);
});

it("does not reuse a catalog after natural exit, even with the same epoch and ID", async () => {
  const { driver, opts, notify, hooks, launch } = open("qwen");
  expect(await driver.resume("abc", opts)).toBe(true);
  notify(report("first"));
  expect(driver.commandSnapshot()?.commands[0]?.name).toBe("first");
  const original = hooks();
  const child = launch.record.mock.calls[0]?.[0];
  const closed = once(child, "close");
  const observations: Array<ReturnType<AcpDriver["commandSnapshot"]>> = [];
  child.once("exit", () => {
    observations.push(driver.commandSnapshot());
    notify(report("buffered"));
    observations.push(driver.commandSnapshot());
  });
  child.stdin.end();
  const afterEnd = driver.commandSnapshot();
  await closed;
  expect(observations).toEqual([undefined, undefined]);
  expect(afterEnd).toBeUndefined();
  expect(launch.exited).toHaveBeenCalledTimes(1);
  expect(driver.commandSnapshot()).toBeUndefined();
  vi.restoreAllMocks();
  const next = open("qwen");
  expect(await next.driver.resume("abc", next.opts)).toBe(true);
  expect(next.driver.commandSnapshot()).toBeUndefined();
  next.notify(report("current"));
  notify(report("late"));
  original.onClose("delayed close");
  expect(driver.commandSnapshot()).toBeUndefined();
  expect(next.driver.commandSnapshot()?.commands[0]?.name).toBe("current");
});

it("forgets the initial catalog when applying a different selected model", async () => {
  const { driver, opts, notify, boundary, rec } = open("qwen", { config: true });
  boundary.afterOpen = () => notify(report("before"));
  await driver.start({ ...opts, model: "m" });
  await rec.turn(1);
  expect(driver.commandSnapshot()).toBeUndefined();
  notify(report("after"));
  expect(driver.commandSnapshot()?.commands[0]?.name).toBe("after");
});

it("does not retain metadata after the tool reports a lost login", async () => {
  const { driver, opts, boundary, notify, rec } = open("qwen", {
    fail: "session/prompt",
    error: { code: -32000, message: "Authentication required" },
  });
  boundary.prompt = () => notify(report("before"));
  await driver.start(opts);
  expect(await rec.turn(1)).toMatchObject({ state: "failed", code: "not_logged_in" });
  notify(report("late"));
  expect(driver.commandSnapshot()).toBeUndefined();
});

it("invalidates observations on configuration, mode and stop", async () => {
  const { driver, opts, notify } = open("copilot");
  expect(await driver.resume("abc", opts)).toBe(true);
  notify(report("before"));
  expect(driver.commandSnapshot()).toBeDefined();
  notify({ sessionUpdate: "config_option_update", configOptions: [] });
  expect(driver.commandSnapshot()).toBeUndefined();
  notify(report("fresh"));
  expect(driver.commandSnapshot()).toBeDefined();
  notify({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
  expect(driver.commandSnapshot()).toBeUndefined();
  await driver.stop();
  notify(report("late"));
  expect(driver.commandSnapshot()).toBeUndefined();
});

it.each([{ promptSession: "foreign" }, { promptCwd: "/different" }, { sessionCwd: "/different" }])(
  "retires a mismatched session or directory %j",
  async (cfg) => {
    const { driver, opts, notify, boundary, rec } = open("qwen", cfg);
    boundary.prompt = () => notify(report("before"));
    await driver.start(opts);
    await rec.turn(1);
    notify(report("late"));
    expect(driver.commandSnapshot()).toBeUndefined();
  },
);
