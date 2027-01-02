import { appendFileSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { AcpDescriptor } from "../../../daemon/agents/types.js";
import { AcpDriver } from "../../../daemon/drivers/acp.js";
import { driverMode } from "../../../daemon/drivers/modes.js";
import { allowProof, fakeMachine, isRequest, Recorder, until } from "./helpers.js";

const descriptor: AcpDescriptor<"agy"> = {
  kind: "agy",
  label: "Fake",
  binary: "fake",
  minVersion: "1.0.0",
  testedUpTo: "1.2.4",
  version: (s) => s.match(/\d+\.\d+\.\d+/)?.[0],
  agentName: /^Fake$/,
  acpArgs: ["acp"],
  stripEnv: ["RAISE"],
  login: { args: ["login"], exit: { 0: true, 1: false } },
  loginSteps: "Sign in here",
  options: {
    session: [{ optionId: "session", minVersion: "1.2.3", maxVersion: "1.2.3" }],
    modeChanging: ["switch"],
    question: (_, o) => o.optionId === "answer",
  },
  errors: { auth: /login needed/, network: /network/, quota: /quota/ },
  quirks: ["Legacy set_mode may return no acknowledgement of effective mode. Verify on hardware."],
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});
function open(cfg: Record<string, unknown> = {}) {
  const machine = fakeMachine([], { RAISE: "1", FAKE_ACP: JSON.stringify(cfg) });
  const cwd = machine.dir;
  copyFileSync(
    fileURLToPath(new URL("../../fixtures/bin/common.mjs", import.meta.url)),
    join(cwd, "common.mjs"),
  );
  copyFileSync(
    fileURLToPath(new URL("../../fixtures/bin/acp.mjs", import.meta.url)),
    join(cwd, "fake"),
  );
  const path = join(cwd, "wire");
  const wire = () =>
    existsSync(path)
      ? readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const methods = () => wire().map((m) => m.method);
  const rec = new Recorder();
  const d = new AcpDriver(
    descriptor,
    { env: machine.env, ...(cfg.timeout || cfg.hang ? { timeoutScale: 0.1 } : {}) },
    rec.sink,
  );
  cleanup.push(async () => {
    await d.stop();
    machine.remove();
  });
  const launch = {
    mapping: driverMode,
    claim: vi.fn(),
    record: vi.fn(),
    exited: vi.fn(),
    persist: vi.fn(async () => {
      expect(methods()).not.toContain("session/prompt");
    }),
  };
  const opts = {
    initiator: "person" as const,
    storedCwd: cwd,
    launch,
    conversationId: "c",
    cwd,
    messageId: "m",
    text: "hello",
  };
  return { machine, d, rec, opts, launch, wire, methods };
}
it("gates one launch, negotiates only ACP 1 and persists before prompting", async () => {
  const { d, rec, opts, launch, wire, methods } = open();
  await d.start(opts);
  await rec.turn(1);
  expect(launch.claim).toHaveBeenCalledTimes(1);
  expect(launch.record).toHaveBeenCalledTimes(1);
  expect(launch.persist).toHaveBeenCalledWith({
    sessionId: "abc",
    version: "1.2.3",
    cwd: opts.cwd,
  });
  expect(wire()[0].params).toMatchObject({
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
  expect(wire()[0].params.clientCapabilities.elicitation).toBeUndefined();
  expect(methods()).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
  expect(rec.messages()).toEqual(["hello"]);
  await d.stop();
  await expect(d.start(opts)).rejects.toThrow("A fresh tree admission");
});
it.each([{ protocol: 2 }, { name: "wrong" }])("refuses a mismatched handshake %j", async (cfg) => {
  const { d, opts, methods } = open(cfg);
  await expect(d.start(opts)).rejects.toThrow();
  expect(methods()).toEqual(["initialize"]);
});
it.each([false, true])(
  "restores explicit mode after resume or isolated load (%s)",
  async (load) => {
    const { d, rec, opts, wire, methods } = open({ load });
    expect(await d.resume("abc", opts)).toBe(true);
    expect(rec.events).toEqual([]);
    await d.send("hi", false);
    await rec.turn(1);
    expect(methods().filter(Boolean)).toEqual([
      "initialize",
      load ? "session/load" : "session/resume",
      "session/set_mode",
      "session/prompt",
    ]);
    if (load) expect(wire().find((m) => m.id === 42).result.outcome.outcome).toBe("cancelled");
    expect(rec.messages()).toEqual(["hello"]);
    expect(rec.types()).not.toContain("request");
  },
);
it("never opens a new session after unknown resume", async () => {
  const { d, opts, methods } = open({ fail: "session/resume" });
  await expect(d.resume("abc", opts)).rejects.toThrow("missing");
  expect(methods()).toEqual(["initialize", "session/resume"]);
});
it("rejects changed stored cwd", async () => {
  const { d, opts, methods } = open();
  expect(await d.resume("abc", { ...opts, storedCwd: "/other" })).toBe(false);
  expect(methods()).toEqual([]);
});
it.each([false, true])(
  "applies settings by category before legacy methods (%s)",
  async (config) => {
    const { d, opts, wire, rec } = open({ config });
    await d.start({ ...opts, model: "m", ...(config && { effort: "high" }) });
    await rec.turn(1);
    const settings = wire().slice(2, -1);
    expect(settings.map((m) => m.params.configId ?? m.method)).toEqual(
      config
        ? ["id-model", "id-thought_level", "id-mode"]
        : ["session/set_model", "session/set_mode"],
    );
  },
);
it.each([false, true])("rejects unlisted values (%s)", async (config) => {
  const { d, opts, rec } = open({ config });
  await expect(d.start({ ...opts, model: "bad" })).rejects.toMatchObject({
    failureCode: "invalid_config",
    message: expect.stringMatching(/offers m|offers default/),
  });
  expect(rec.events).toContainEqual(
    expect.objectContaining({ type: "notice", code: "settings_not_applied" }),
  );
});
it.each(["plan", undefined])("does not upgrade unavailable mode %s", async (mode) => {
  const { d, opts } = open({ offered: ["auto"] });
  await expect(d.start({ ...opts, ...(mode && { mode }) })).rejects.toThrow("offers auto");
});
it.each([false, true])(
  "resets a stronger restored mode, fails if it sticks (%s)",
  async (stuck) => {
    const { d, opts, methods } = open({ config: true, current: "auto", stuck });
    if (stuck) await expect(d.resume("abc", opts)).rejects.toThrow("permission mode");
    else expect(await d.resume("abc", opts)).toBe(true);
    expect(methods()).toContain("session/set_config_option");
    expect(methods()).not.toContain("session/prompt");
  },
);
it.each([
  { sessionUpdate: "current_mode_update", currentModeId: "auto" },
  { sessionUpdate: "current_mode_update", currentModeId: "unknown" },
  {
    sessionUpdate: "config_option_update",
    configOptions: [{ category: "mode", currentValue: "auto" }],
  },
])("stops on unrequested escalation %j", async (change) => {
  const { d, opts, rec, launch } = open({ change });
  await d.start(opts);
  expect(await rec.turn(1)).toMatchObject({ code: "mode_rejected" });
  expect(rec.events).toContainEqual(
    expect.objectContaining({ type: "notice", code: "mode_changed" }),
  );
  await until(() => launch.exited.mock.calls.length > 0);
  expect(launch.exited).toHaveBeenCalledWith("failed");
});
it("restores a lower mode before a subsequent prompt", async () => {
  const { d, opts, rec, methods } = open({
    change: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
  });
  await d.start(opts);
  await rec.turn(1);
  await d.send("again", false);
  await rec.turn(2);
  expect(methods().slice(-3)).toEqual(["session/prompt", "session/set_mode", "session/prompt"]);
});
const option = (optionId: string, kind = "allow_once") => ({ optionId, kind });
it.each(["1.2.3", "1.2.4"])("retains exact verified scope and raw ids for %s", async (version) => {
  const { d, opts, rec, wire, machine } = open({
    version,
    toolCall: {
      title: "Run command",
      kind: "execute",
      rawInput: { command: "echo ok", cwd: "/repo" },
    },
    options: [
      option("raw id"),
      option("switch"),
      option("x", "unknown"),
      option("other", "allow_always"),
      option("session", "allow_always"),
      option("deny", "reject_once"),
    ],
  });
  await d.start({ ...opts, text: "ask", mode: "yolo" });
  const req = await rec.next(isRequest);
  expect(machine.starts()[0]?.argv).toEqual(["acp", "--dangerously-skip-permissions"]);
  expect(req.options.map((o) => [o.id, o.decision])).toEqual(
    version === "1.2.3"
      ? [
          ["o1", "allow"],
          ["o2", "allow-session"],
          ["o3", "deny"],
        ]
      : [
          ["o1", "allow"],
          ["o2", "deny"],
        ],
  );
  expect(rec.events.some((e) => e.type === "notice" && e.code === "approval_in_full_access")).toBe(
    true,
  );
  expect(wire().some((m) => m.id === 42)).toBe(false);
  await d.answer(req.requestId, "o1", allowProof(req, "o1"));
  await rec.turn(1);
  expect(wire().at(-1).result.outcome.optionId).toBe("raw id");
});
it("keeps question choices", async () => {
  const { d, opts, rec } = open({ options: [option("answer")] });
  await d.start({ ...opts, text: "ask" });
  const req = await rec.next(isRequest);
  expect(req.options[0]?.decision).toBe("choice");
  expect(req.purpose).toBeUndefined();
});
it("cancels an unusable permission with a notice", async () => {
  const { d, opts, rec, wire } = open({ options: [option("forever", "allow_always")] });
  await d.start({ ...opts, text: "ask" });
  await rec.next((e) => e.type === "notice" && e.code === "approval_unavailable");
  await until(() => wire().some((m) => m.result?.outcome.outcome === "cancelled"));
  expect(rec.types()).not.toContain("request");
});
it.each([false, true])("interrupt closes requests and stops a hung tree (%s)", async (hang) => {
  const { d, opts, rec, wire, methods, launch } = open({ hang });
  await d.start({ ...opts, text: "ask" });
  const req = await rec.next(isRequest);
  if (hang) {
    await expect(d.send("again", true)).rejects.toThrow("stopped");
    expect(launch.exited).toHaveBeenCalledWith("interrupted");
  } else {
    await d.send("again", true);
    await rec.turn(2);
  }
  expect(await d.answer(req.requestId, "o1")).toBe(false);
  expect(wire().find((m) => m.id === 42).result.outcome.outcome).toBe("cancelled");
  expect(methods()).toContain("session/cancel");
});
it.each(["end_turn", "refusal", "max_tokens", "max_turn_requests"])(
  "maps %s and rejects unknown requests",
  async (stop) => {
    const { d, opts, rec, wire } = open({ stop, unknown: true });
    await d.start(opts);
    expect((await rec.turn(1)).state).toBe(stop === "refusal" ? "failed" : "ended");
    await until(() => wire().some((m) => m.error?.code === -32601));
  },
);
it.each(["initialize", "session/new", "session/resume", "session/load", "probe", "pattern"])(
  "refuses explicit no-login at %s",
  async (fail) => {
    const { d, opts, methods } = open({
      fail: fail === "pattern" ? "initialize" : fail,
      login: fail === "probe" ? 1 : 2,
      load: fail === "session/load",
      error:
        fail === "pattern"
          ? { code: -5, message: "login needed" }
          : { code: -32000, message: "auth_required" },
    });
    await expect(
      fail === "session/resume" || fail === "session/load" ? d.resume("abc", opts) : d.start(opts),
    ).rejects.toThrow("Sign in here");
    expect(methods()).not.toContain("session/prompt");
    expect(methods()).not.toContain("authenticate");
  },
);
it.each([
  ["network", "could not reach"],
  ["quota", "usage limit"],
  ["auth_required", "Sign in here"],
])("classifies %s without retry", async (message, expected) => {
  const { d, rec, opts, methods } = open({ fail: "session/prompt", error: { code: -1, message } });
  await d.start(opts);
  expect(await rec.turn(1)).toMatchObject({
    code: message === "auth_required" ? "not_logged_in" : message,
    diagnostic: message,
    error: expect.stringContaining(expected),
  });
  expect(methods().filter((m) => m === "session/prompt")).toHaveLength(1);
});
it.each([{ version: "1.2.5" }, { version: "?" }, { versionExit: 1 }, { timeout: true }])(
  "blocks unverified agent launch and resume %j",
  async (cfg) => {
    for (const resume of [false, true]) {
      const { d, opts, machine } = open(cfg);
      const agent = { ...opts, initiator: "agent" as const };
      await expect(resume ? d.resume("abc", agent) : d.start(agent)).rejects.toThrow(
        /newer than|version could not be checked/,
      );
      expect(machine.starts()).toEqual([]);
    }
  },
);
it.each(["1.2.5", "?"])("warns people but starts %s", async (version) => {
  const { d, opts, rec } = open({ version });
  await d.start(opts);
  await rec.turn(1);
  expect(rec.events).toContainEqual(
    expect.objectContaining({
      type: "notice",
      code: version === "?" ? "version_unknown" : "version_newer",
    }),
  );
});
it("rejects a missing initiator before spawn", async () => {
  const { d, opts, machine } = open();
  const { initiator, ...missing } = opts;
  // @ts-expect-error Exercise malformed runtime input.
  await expect(d.start(missing)).rejects.toThrow("initiator");
  expect(machine.starts()).toEqual([]);
});
it("does not prompt after a failed session write", async () => {
  const { d, opts, launch, methods } = open();
  launch.persist.mockRejectedValueOnce(Error("storage failed"));
  await expect(d.start(opts)).rejects.toThrow("storage failed");
  expect(methods()).not.toContain("session/prompt");
});
it.each(["?", "1.2.5"])(
  "rechecks a replaced binary before an agent relaunch (%s)",
  async (version) => {
    const { d, opts, rec, machine } = open();
    const agent = { ...opts, initiator: "agent" as const };
    await d.start(agent);
    await rec.turn(1);
    await d.stop();
    appendFileSync(join(machine.dir, "fake"), "\n// replaced");
    machine.env.FAKE_ACP = JSON.stringify({ version });
    const replacement = new AcpDriver(descriptor, { env: machine.env }, rec.sink);
    try {
      await expect(replacement.resume("abc", agent)).rejects.toThrow(
        /newer than|version could not be checked/,
      );
      expect(machine.starts()).toHaveLength(1);
    } finally {
      await replacement.stop();
    }
  },
);
it("blocks agent work until a version is verified", async () => {
  const { opts, rec, machine } = open();
  const unverified = new AcpDriver(
    { ...descriptor, testedUpTo: "unverified" },
    { env: machine.env },
    rec.sink,
  );
  try {
    await expect(unverified.start({ ...opts, initiator: "agent" })).rejects.toThrow();
    expect(machine.starts()).toHaveLength(0);
  } finally {
    await unverified.stop();
  }
});
it("uses only the last complete UTF-8 characters of stderr", async () => {
  const { d, opts, rec } = open({ stderr: true });
  await d.start(opts);
  const error = (await rec.turn(1)).error ?? "";
  expect(error).toMatch(/字+END$/);
  expect(error).not.toContain("�");
  expect(error).not.toContain("ignore me");
  expect(Buffer.byteLength(error.split("stopped: ").at(-1) ?? "")).toBeLessThanOrEqual(1024);
  expect(rec.messages()).toEqual([]);
});
it("refuses legacy sessions without their stored directory", async () => {
  const { d, opts, machine } = open();
  const { storedCwd, ...legacy } = opts;
  await expect(d.resume("abc", legacy)).rejects.toThrow("older version");
  expect(machine.starts()).toEqual([]);
});
it.each(["unknown", "legacy"] as const)(
  "does not run an executable of %s identity",
  async (identity) => {
    const { opts, rec, machine } = open();
    const guarded = new AcpDriver(
      { ...descriptor, preExecIdentity: () => identity },
      { env: machine.env },
      rec.sink,
    );
    try {
      await expect(guarded.start(opts)).rejects.toThrow(/identity|legacy/);
      expect(machine.starts()).toEqual([]);
    } finally {
      await guarded.stop();
    }
  },
);
it("rejects another start on a live tree", async () => {
  const { d, opts, rec, methods } = open();
  await d.start(opts);
  await rec.turn(1);
  await expect(d.start(opts)).rejects.toThrow("A fresh tree admission");
  expect(methods().filter((m) => m === "session/prompt")).toHaveLength(1);
});
it.each(["auth_required", "quota", "network"])(
  "a rescan uses fresh login evidence after a turn error (%s)",
  async (message) => {
    const { d, opts, rec, machine } = open({
      fail: "session/prompt",
      error: { code: -1, message },
    });
    await d.start(opts);
    await rec.turn(1);
    const { detectAcpAgent } = await import("../../../daemon/drivers/detect.js");
    const detection = await detectAcpAgent(descriptor, { env: machine.env, home: machine.dir });
    expect(detection.loggedIn).toBeNull();
  },
);
it("journals the ACP identity and closes interrupted requests as cancelled", async () => {
  const { admittedRequest, startTestDaemon, removeDir } = await import("../helpers.js");
  const { machine } = open();
  const daemon = await startTestDaemon({
    registry: {
      create: (_, sink) => new AcpDriver(descriptor, { env: machine.env }, sink),
      detect: async () => [],
      usage: async () => ({ unsupported: true, reason: "unused" }),
    },
  });
  try {
    const conversationId = "acp";
    const started = await admittedRequest(daemon.socketPath, {
      op: "start",
      kind: "agy",
      conversationId,
      cwd: machine.dir,
      text: "ask",
      messageId: "first",
    });
    expect(started).toMatchObject({ ok: true });
    const { SessionStore } = await import("../../../daemon/sessions.js");
    expect(await new SessionStore(daemon.stateDir).read(conversationId)).toMatchObject({
      driverCwd: machine.dir,
      driverVersion: "1.2.3",
      driverSessionId: "abc",
    });
    await daemon.events.next((b) => b.state === "waiting");
    expect(
      await admittedRequest(daemon.socketPath, {
        op: "send",
        conversationId,
        text: "again",
        messageId: "second",
        interrupt: true,
      }),
    ).toMatchObject({ ok: true });
    await daemon.events.next(
      (b) =>
        b.events?.some(
          (e) => e.type === "external_request_closed" && e.payload.reason === "cancelled",
        ) ?? false,
    );
  } finally {
    await daemon.stop();
    removeDir(daemon.stateDir);
  }
});
it("rejects a mode config response that omits the effective mode", async () => {
  const { d, opts, methods } = open({ config: true, omitMode: true });
  await expect(d.start(opts)).rejects.toThrow("permission mode");
  expect(methods()).not.toContain("session/prompt");
});
it.each(["a/b", "bad\n", "a".repeat(257)])(
  "refuses invalid session identifiers",
  async (sessionId) => {
    const { d, opts, launch, methods } = open({ sessionId });
    await expect(d.start(opts)).rejects.toThrow(/session/i);
    expect(launch.persist).not.toHaveBeenCalled();
    expect(methods()).not.toContain("session/prompt");
  },
);
it("drops incomplete stderr bytes and common tokens", async () => {
  const { d, opts, rec } = open({ secret: true });
  await d.start(opts);
  const error = (await rec.turn(1)).error;
  expect(error).toContain("diagnostic");
  expect(error).not.toMatch(/�|sk-|ghp_|sample/);
});
// A legacy set_mode acknowledgement may be empty. Only reports since the write confirm or contradict it.
it.each([{ current: "auto" }, { duringModel: "auto" }])(
  "accepts stale pre-write evidence on legacy resume %j",
  async (cfg) => {
    const { d, opts } = open(cfg);
    expect(await d.resume("abc", { ...opts, mode: "plan", model: "m" })).toBe(true);
  },
);
it.each([{ stuck: true }, { offered: ["auto"] }])(
  "propagates legacy mode refusal on resume %j",
  async (cfg) => {
    const { d, opts, methods } = open(cfg);
    await expect(d.resume("abc", { ...opts, model: "m" })).rejects.toThrow(
      /permission mode|does not offer/,
    );
    expect(methods()).not.toContain("session/prompt");
  },
);
it("refuses a flag-only launch contradicted during model selection", async () => {
  const { d, opts, methods } = open({ duringModel: "auto" });
  await expect(d.start({ ...opts, mode: "yolo", model: "m" })).rejects.toThrow("permission mode");
  expect(methods()).not.toContain("session/prompt");
});
it("does not deliver a prompt superseded while restoring permission mode", async () => {
  const { d, opts, wire, rec, methods } = open({
    deferRestore: true,
    change: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
  });
  await d.start(opts);
  await rec.turn(1);
  const pending = d.send("superseded", false);
  await until(() => methods().filter((m) => m === "session/set_mode").length === 2);
  await Promise.all([pending, d.send("replacement", true)]);
  await rec.turn(3);
  expect(
    wire()
      .filter((m) => m.method === "session/prompt")
      .map((m) => m.params.prompt[0].text),
  ).toEqual(["hello", "replacement"]);
});
it("bounds retained text on a character boundary", async () => {
  const { d, opts, rec } = open({ flood: "text" });
  await d.start(opts);
  await rec.turn(1);
  expect(rec.messages()).toEqual(["字".repeat(Math.floor(65536 / 3))]);
  await d.send("again", false);
  await rec.turn(2);
  const ids = rec.events.flatMap((e) =>
    e.type === "notice" && e.code === "output_limit" ? [e.noticeId] : [],
  );
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
});
it.each(["asks", "tools"])("stops a tree that overflows %s", async (flood) => {
  const { d, opts, rec, launch } = open({ flood });
  await d.start(opts);
  expect((await rec.turn(1)).state).toBe("failed");
  await until(() => launch.exited.mock.calls.length > 0);
  expect(rec.events).toContainEqual(
    expect.objectContaining({ type: "notice", code: "output_limit" }),
  );
  expect(rec.types().filter((t) => t === "request").length).toBeLessThanOrEqual(50);
  expect(rec.events.length).toBeLessThan(200);
});
it("coalesces repeated updates without losing the terminal state", async () => {
  const { d, opts, rec } = open({ flood: "same" });
  await d.start(opts);
  await rec.turn(1);
  expect(rec.events.length).toBeLessThan(20);
  expect(rec.events.at(-2)).toMatchObject({ type: "activity", status: "done" });
});
it("paces a long turn with 1200 tool calls and five updates each", async () => {
  const { d, opts, rec } = open({ flood: "long" });
  await d.start(opts);
  await until(() => rec.events.length >= 100);
  expect(rec.events.length).toBeLessThan(200);
  await rec.turn(1);
  expect((await rec.turn(1)).state).toBe("ended");
  expect(rec.events.filter((e) => e.type === "activity" && e.status === "done")).toHaveLength(1200);
}, 80000);

it("keeps the newest running status and delivers completion immediately", async () => {
  const { AcpEvents } = await import("../../../daemon/drivers/acp-events.js");
  vi.useFakeTimers();
  const deliver = vi.fn();
  const events = new AcpEvents(deliver, () => {
    throw Error("overflow");
  });
  try {
    const running = {
      type: "activity",
      activityId: "x",
      title: "first",
      status: "running",
    } as const;
    events.push(running);
    events.push({ ...running, title: "second" });
    events.push({ ...running, title: "third" });
    vi.advanceTimersByTime(249);
    expect(deliver).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(deliver).toHaveBeenLastCalledWith({ ...running, title: "third" });
    events.push({ ...running, status: "done" });
    expect(deliver).toHaveBeenCalledTimes(3);
  } finally {
    events.close();
    vi.useRealTimers();
  }
});
it("bounds unfinished calls even when the queue drains continuously", async () => {
  const { AcpEvents } = await import("../../../daemon/drivers/acp-events.js");
  vi.useFakeTimers();
  const overflow = vi.fn();
  const events = new AcpEvents(() => {}, overflow);
  try {
    for (let i = 0; i < 2001; i++) {
      events.push({ type: "activity", activityId: String(i), title: "work", status: "running" });
      vi.advanceTimersByTime(100);
    }
    expect(overflow).toHaveBeenCalledTimes(1);
  } finally {
    events.close();
    vi.useRealTimers();
  }
});
it("redacts stderr when the token prefix lies outside the retained bytes", async () => {
  const { d, opts, rec } = open({ cut: true });
  await d.start(opts);
  expect((await rec.turn(1)).error).not.toContain("secret");
});
it.each(["exit", "error", "cancel"])("delivers queued final output on %s", async (flood) => {
  const { d, opts, rec } = open({ flood });
  await d.start(opts);
  if (flood === "cancel") {
    await until(() => rec.events.length >= 100);
    await d.send("next", true);
  }
  await rec.turn(1);
  const before = rec.events.slice(0, rec.types().indexOf("turn"));
  expect(before.filter((e) => e.type === "activity")).toHaveLength(110);
  expect(before.at(-1)).toMatchObject({ type: "message", text: "hello" });
});
it("completes a long turn of 3000 sequential calls without retaining terminal ids", async () => {
  const { AcpEvents } = await import("../../../daemon/drivers/acp-events.js");
  vi.useFakeTimers();
  const overflow = vi.fn();
  const deliver = vi.fn();
  const events = new AcpEvents(deliver, overflow);
  try {
    for (let i = 0; i < 3000; i++) {
      const activity = { type: "activity", activityId: String(i), title: "work" } as const;
      events.push({ ...activity, status: "running" });
      events.push({ ...activity, status: "done" });
      vi.advanceTimersByTime(150);
    }
    expect(overflow).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledTimes(6000);
  } finally {
    events.close();
    vi.useRealTimers();
  }
});
it("redacts bearer credentials when clipping splits the scheme", async () => {
  const { d, opts, rec } = open({ cut: "bearer" });
  await d.start(opts);
  expect((await rec.turn(1)).error).not.toContain("secret");
});

it("never retains titles from already completed calls in a long turn", async () => {
  const { d, opts, rec } = open();
  await d.start({ ...opts, text: "ask" });
  await rec.next(isRequest);
  // Keep the process alive while feeding a sustained stream below the bucket rate.
  const clock = vi.spyOn(performance, "now");
  const now = performance.now();
  const internals = d as unknown as {
    onNotification: (method: string, params: Record<string, unknown>, epoch: number) => void;
    epoch: number;
    titles: Map<string, string>;
  };
  try {
    for (let i = 0; i < 2100; i++) {
      clock.mockReturnValue(now + (i + 1) * 60);
      internals.onNotification(
        "session/update",
        {
          sessionId: "abc",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: String(i),
            title: "finished",
            status: "completed",
          },
        },
        internals.epoch,
      );
      expect(internals.titles.size).toBe(0);
    }
    expect(rec.types().filter((t) => t === "activity")).toHaveLength(2100);
  } finally {
    clock.mockRestore();
  }
});

it("paces distinct notice IDs and flushes queued notices on abnormal exit", async () => {
  const { AcpEvents } = await import("../../../daemon/drivers/acp-events.js");
  vi.useFakeTimers();
  const deliver = vi.fn();
  const events = new AcpEvents(deliver, () => {
    throw Error("unexpected overflow");
  });
  try {
    const notice = (i: number) =>
      ({ type: "notice", noticeId: `n${i}`, code: "mode_change_required" }) as const;
    for (let i = 0; i < 102; i++) events.push(notice(i));
    expect(deliver).toHaveBeenCalledTimes(100);
    events.flushOutput();
    expect(deliver.mock.calls.slice(-2)).toEqual([[notice(100)], [notice(101)]]);
  } finally {
    events.close();
    vi.useRealTimers();
  }
});

it("masks credentials before the RPC detail length limit", async () => {
  const message = `${"x".repeat(991)} https://account:private${"z".repeat(50)}@example.invalid`;
  const { d, rec, opts } = open({ fail: "session/prompt", error: { code: -1, message } });
  await d.start(opts);
  const turn = await rec.turn(1);
  expect(turn.diagnostic).toContain("[REDACTED]");
  expect(turn.diagnostic).not.toContain("private");
});

it("checks ACP login again on launch after successful detection", async () => {
  const { machine, d, opts, launch } = open({ login: 0 });
  const { detectAcpAgent } = await import("../../../daemon/drivers/detect.js");
  expect((await detectAcpAgent(descriptor, { env: machine.env, home: machine.dir })).loggedIn).toBe(
    true,
  );
  machine.env.FAKE_ACP = JSON.stringify({ login: 1 });
  await expect(d.start(opts)).rejects.toMatchObject({ failureCode: "not_logged_in" });
  expect(launch.claim).not.toHaveBeenCalled();
});
it("rejects a model left unchanged by an ACP config write", async () => {
  const { d, opts, methods } = open({ config: true, stuck: true });
  await expect(d.start({ ...opts, model: "m" })).rejects.toMatchObject({
    failureCode: "invalid_config",
  });
  expect(methods()).not.toContain("session/prompt");
});
it.each([
  ["model", false],
  ["thought_level", true],
  ["mode", true],
] as const)(
  "rejects ACP reset of %s during mode selection (same chunk %s)",
  async (reset, sameChunk) => {
    const { d, opts, methods } = open({ config: true, reset, sameChunk });
    await expect(d.start({ ...opts, model: "m", effort: "high" })).rejects.toMatchObject({
      failureCode: reset === "mode" ? "mode_rejected" : "invalid_config",
    });
    expect(methods()).not.toContain("session/prompt");
  },
);

it("only the prompt response confirms idle, session notifications have no prompt id", async () => {
  const { d, opts, rec, wire } = open();
  let delayedUpdate: () => void = () => {
    throw Error("Missing child");
  };
  await d.start({
    ...opts,
    launch: {
      ...opts.launch,
      record(child) {
        delayedUpdate = () => {
          const params = {
            sessionId: "abc",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "late" },
            },
          };
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params })}\n`,
          );
        };
      },
    },
  });
  await rec.turn(1);
  const before = wire();
  expect(d.observe()).toBe("idle");
  expect(d.observe()).toBe("idle");
  expect(wire()).toEqual(before);
  await d.send("ask", false);
  delayedUpdate();
  expect(d.observe()).toBeUndefined();
  await rec.next(isRequest);
  expect(d.observe()).toBeUndefined();
  await d.stop();
  expect(d.observe()).toBeUndefined();
});

it.each([
  [{ caps: { loadSession: true } }, "attempt"],
  [{ caps: { sessionCapabilities: { resume: {} } } }, "attempt"],
  [{ caps: {} }, undefined],
  [{ caps: { sessionCapabilities: { resume: true }, loadSession: "true" } }, undefined],
  [{ sessionCwd: "/different" }, undefined],
  [{ promptCwd: "/different" }, undefined],
  [{ promptSession: "different" }, undefined],
  [{ stop: "cancelled" }, undefined],
  [{ stop: "max_tokens" }, undefined],
  [{ stop: "refusal" }, undefined],
] as const)("requires ACP capabilities and a successful end turn %j", async (cfg, disposition) => {
  const { d, rec, opts, wire } = open(cfg);
  await d.start(opts);
  await rec.turn(1);
  const before = wire();
  expect(d.resumeEvidence()).toEqual(
    disposition ? { sessionId: "abc", cwd: opts.cwd, disposition } : undefined,
  );
  expect(wire()).toEqual(before);
});
it.each([
  [{ caps: {} }, "idle"],
  [{ caps: {}, promptSession: "abc" }, "idle"],
  [{ sessionCwd: "/different" }, undefined],
  [{ caps: {}, sessionCwd: "/different" }, undefined],
  [{ promptCwd: "/different" }, undefined],
  [{ promptSession: "different" }, undefined],
] as const)("checks ACP binding independently of resume capability %j", async (cfg, idle) => {
  const { d, rec, opts } = open(cfg);
  await d.start(opts);
  expect((await rec.turn(1)).state).toBe("ended");
  expect(d.observe()).toBe(idle);
  expect(d.resumeEvidence()).toBeUndefined();
});

it.each([false, true])(
  "rejects a replacement session id on ACP resume or load (load %s)",
  async (load) => {
    const { d, rec, opts } = open({ sessionId: "different", load });
    expect(await d.resume("abc", opts)).toBe(true);
    await d.send("hello", false);
    expect((await rec.turn(1)).state).toBe("ended");
    expect(d.observe()).toBeUndefined();
    expect(d.resumeEvidence()).toBeUndefined();
  },
);

it("keeps a conflicting ACP binding unknown when the next reply omits identity", async () => {
  const { d, rec, opts } = open({ promptSession: "different" });
  await d.start(opts);
  await rec.turn(1);
  await d.send("ask", false);
  const req = await rec.next(isRequest);
  await d.answer(req.requestId, "o1", allowProof(req, "o1"));
  expect((await rec.turn(2)).state).toBe("ended");
  expect(d.observe()).toBeUndefined();
  expect(d.resumeEvidence()).toBeUndefined();
});
