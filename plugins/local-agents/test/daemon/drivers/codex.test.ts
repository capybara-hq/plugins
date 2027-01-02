import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexDriver, codexAsk, codexUsageReport } from "../../../daemon/drivers/codex.js";
import { detectAgent } from "../../../daemon/drivers/detect.js";
import { driverMode } from "../../../daemon/drivers/modes.js";
import { selectGroupHelper } from "../../../daemon/drivers/process.js";
import { toExternalEvents } from "../../../daemon/events.js";
import {
  alive,
  allowProof,
  type FakeMachine,
  fakeMachine,
  isRequest,
  Recorder,
  testLaunch,
  until,
} from "./helpers.js";

let machine: FakeMachine | undefined;
let driver: CodexDriver | undefined;

afterEach(async () => {
  await driver?.stop();
  driver = undefined;
  machine?.remove();
  machine = undefined;
});

const open = (env: Record<string, string> = {}) => {
  machine = fakeMachine(["codex"], env);
  const rec = new Recorder();
  driver = new CodexDriver({ env: machine.env }, rec.sink);
  return { rec, d: driver, m: machine };
};

const startOpts = (cwd: string, text: string, mode = "default") => ({
  launch: testLaunch,
  initiator: "person" as const,
  conversationId: "c1",
  cwd,
  text,
  messageId: "m1",
  model: "gpt-fake",
  effort: "high",
  mode,
});

describe("codex driver", () => {
  it("preserves the missing helper diagnostic on resume without running the CLI", async () => {
    const { d, m } = open();
    await expect(
      d.resume("known", {
        cwd: m.dir,
        initiator: "person" as const,
        conversationId: "c1",
        launch: {
          ...testLaunch,
          claim() {
            selectGroupHelper("linux", () => false);
          },
        },
      }),
    ).rejects.toThrow(/Missing local agent launch helper.*python3/);
    expect(m.starts()).toEqual([]);
  });

  it("starts a thread and reports the session, partial text, message and turn end", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "hello"));
    const terminal = await rec.turn(1);
    expect(terminal).toEqual({
      type: "turn",
      state: "ended",
      replyMessageId: rec.events.find((e) => e.type === "message")?.messageId,
    });
    expect(rec.events.find((e) => e.type === "session")).toMatchObject({ type: "session" });
    expect(rec.events.filter((e) => e.type === "delta").at(-1)).toMatchObject({
      text: "echo: hello",
    });
    expect(rec.messages()).toEqual(["echo: hello"]);
    expect(m.starts()).toEqual([
      { name: "codex", argv: ["app-server"], cwd: m.dir, capybaraEnv: [] },
    ]);
  });

  it("turns an approval request into a request and the answer resumes the turn", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "ask please"));
    const req = await rec.next(isRequest);
    expect(req.title).toBe("Allow this command?");
    const [event] = toExternalEvents(req, { treeId: "tree", turnId: "turn" });
    if (event?.type !== "external_request") throw Error();
    expect(event.payload.purpose).toBe("approval");
    expect(event.payload.options.map((o) => o.answer?.decision)).toEqual([
      "allow",
      "allow-session",
      "deny",
      "cancel",
    ]);
    expect(req.review?.text).toContain("rm -rf build");
    expect(req.options.map((o) => o.id)).toEqual(["accept", "accept-session", "decline", "abort"]);
    await d.answer(req.requestId, "accept-session", allowProof(req, "accept-session"));
    const terminal = await rec.turn(1);
    expect(terminal).toEqual({
      type: "turn",
      state: "ended",
      replyMessageId: rec.events.find((e) => e.type === "message")?.messageId,
    });
    expect(rec.messages()).toEqual(["answered: acceptForSession"]);
    expect(
      rec.events.filter((e) => e.type === "activity" && !e.title.includes("not been tested")),
    ).toMatchObject([
      { status: "running", title: "Run: rm -rf build" },
      { status: "done", detail: "done" },
    ]);
  });

  it("checks a queued turn again at dispatch", async () => {
    const { rec, d, m } = open();
    let checked = false;
    await d.start(startOpts(m.dir, "ask"));
    const req = await rec.next(isRequest);
    await d.send("queued", false, {
      messageId: "queued",
      checkTurn: () => {
        checked = true;
        throw Error("revoked");
      },
    });
    expect(checked).toBe(false);
    await d.answer(req.requestId, "decline");
    expect(await rec.turn(2)).toMatchObject({ state: "failed", error: "revoked" });
    expect(checked).toBe(true);
    expect(rec.messages()).not.toContain("echo: queued");
  });
  it("an interrupt cancels the running turn, then sends; a plain send waits its turn", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "hold on"));
    await d.send("queued", false);
    await d.send("now", true);
    await rec.turn(3);
    expect(rec.turns().map((t) => t.state)).toEqual(["ended", "ended", "ended"]);
    expect(rec.messages()).toEqual(["echo: now", "echo: queued"]);
  });

  it("resumes a stored thread by its id in a new process, and refuses one it does not know", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "one"));
    await rec.turn(1);
    const sessionId = (rec.events.find((e) => e.type === "session") as { sessionId: string })
      .sessionId;
    await d.stop();

    const rec2 = new Recorder();
    driver = new CodexDriver({ env: m.env }, rec2.sink);
    expect(
      await driver.resume(sessionId, {
        launch: testLaunch,
        initiator: "person" as const,
        conversationId: "c1",
        cwd: m.dir,
      }),
    ).toBe(true);
    expect(driver.resumeEvidence()).toBeUndefined();
    await driver.send("two", false);
    expect(await rec2.turn(1)).not.toHaveProperty("replyMessageId");
    expect(driver.resumeEvidence()).toEqual({ sessionId, cwd: m.dir, disposition: "attempt" });
    expect(rec2.messages()).toEqual(["echo: two"]);

    const rec3 = new Recorder();
    const other = new CodexDriver({ env: m.env }, rec3.sink);
    expect(
      await other.resume("thr_unknown", {
        launch: testLaunch,
        initiator: "person" as const,
        conversationId: "c2",
        cwd: m.dir,
      }),
    ).toBe(false);
    expect(rec3.events).toMatchObject([{ type: "notice", code: "version_unverified" }]);
  });

  it.each(["initialize", "thread/start", "turn/start"])(
    "classifies vendor refusals during %s",
    async (method) => {
      const { d, m } = open({ FAKE_REFUSE_RPC: method });
      await expect(d.start(startOpts(m.dir, "hello"))).rejects.toMatchObject({
        failureCode: "rate_limit",
        diagnostic: "rate limit exceeded",
      });
    },
  );
  it("not logged in: the turn fails with the CLI's message", async () => {
    const { rec, d, m } = open({ FAKE_LOGGED_OUT: "1", FAKE_ACCOUNT: "{}" });
    await d.start(startOpts(m.dir, "hello"));
    expect(await rec.turn(1)).toEqual({
      type: "turn",
      state: "failed",
      code: "not_logged_in",
      diagnostic: expect.stringContaining("Not logged in"),
      error: "Not logged in. Run `codex login`.",
    });
  });

  it("a missing binary refuses the start", async () => {
    machine = fakeMachine([]);
    const rec = new Recorder();
    driver = new CodexDriver({ env: machine.env }, rec.sink);
    await expect(driver.start(startOpts(machine.dir, "hi"))).rejects.toThrow(
      "Codex is not installed on this computer: no `codex` on the login PATH.",
    );
    expect(rec.events).toEqual([]);
  });

  it("stop ends the app server's whole process tree", async () => {
    const { d, m } = open();
    const pidFile = join(m.dir, "child.pid");
    m.env.FAKE_CHILD_PID_FILE = pidFile;
    await d.start(startOpts(m.dir, "hold"));
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);
    await d.stop();
    await until(() => !alive(child));
  });

  it("rejects a lazy relaunch after stop without a fresh tree", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "ask one"));
    const first = await rec.next(isRequest);
    await d.answer(first.requestId, "accept", allowProof(first, "accept"));
    await rec.turn(1);

    await d.stop();
    await expect(d.send("ask two", false)).rejects.toThrow(/fresh tree/);
    expect(m.starts()).toHaveLength(1);
  });

  it("shows a permissions request and answers with the person's grant", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "perm please"));
    const req = await rec.next(isRequest);
    expect(req.purpose).toBe("approval");
    expect(req.title).toBe("Allow these extra permissions?");
    expect(req.review?.text).toContain("needs the network");
    expect(req.options.map((o) => o.id)).toEqual(["grant-turn", "grant-session", "deny"]);
    await d.answer(req.requestId, "grant-session", allowProof(req, "grant-session"));
    await rec.turn(1);
    expect(rec.messages()).toEqual([
      `answered: ${JSON.stringify({ permissions: { network: { enabled: true } }, scope: "session" })}`,
    ]);
  });

  it("shows a request kind it does not know with decline only", async () => {
    const { rec, d, m } = open();
    await d.start(startOpts(m.dir, "other"));
    const req = await rec.next(isRequest);
    const [event] = toExternalEvents(req, { treeId: "tree", turnId: "turn" });
    expect(event?.payload).not.toHaveProperty("purpose");
    expect(req.title).toBe("Codex asks: item/future/requestSomething");
    expect(req.options.map((o) => o.id)).toEqual(["decline"]);
    await d.answer(req.requestId, "decline");
    await rec.turn(1);
    expect(rec.messages()).toEqual([`answered: ${JSON.stringify({ decision: "decline" })}`]);
  });

  it("lines that are not protocol objects are skipped", async () => {
    const { rec, d, m } = open({ FAKE_GARBAGE: "1" });
    await d.start(startOpts(m.dir, "other"));
    const req = await rec.next(isRequest);
    await d.answer(req.requestId, "decline");
    expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
    expect(rec.messages()).toHaveLength(1);
  });

  it("overrides hostile local settings on an omitted mode", async () => {
    const { d, m, rec } = open();
    writeFileSync(
      join(m.dir, "config.toml"),
      'approval_policy = "never"\nsandbox_mode = "danger-full-access"',
    );
    await d.start({
      launch: testLaunch,
      initiator: "person" as const,
      conversationId: "c1",
      cwd: m.dir,
      messageId: "m1",
      text: "hi",
    });
    await rec.turn(1);
    expect(JSON.parse(readFileSync(join(m.dir, "effective.json"), "utf8"))).toEqual({
      approvalPolicy: "on-request",
      sandbox: "read-only",
    });
  });
  it("checks the working directory again when the process is relaunched", async () => {
    const { d, m, rec } = open();
    const cwd = join(m.dir, "project");
    mkdirSync(cwd);
    await d.start(startOpts(cwd, "hello"));
    await rec.turn(1);
    await d.stop();
    renameSync(cwd, join(m.dir, "old"));
    symlinkSync(m.dir, cwd);
    await expect(d.send("again", false)).rejects.toThrow(/directory/);
    expect(m.starts()).toHaveLength(1);
  });
  it("maps modes to an approval policy and a sandbox", () => {
    const codexPolicy = (id: string) => driverMode("codex", id).native.settings;
    expect(codexPolicy("read-only")).toEqual({
      approvalPolicy: "on-request",
      sandbox: "read-only",
    });
    for (const mode of ["constructor", "__proto__", "toString"])
      expect(() => codexPolicy(mode)).toThrow();
    expect(codexPolicy("full-access")).toEqual({
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
    expect(() => codexPolicy("bypassPermissions")).toThrow("Unsupported mode");
  });

  it("normalizes the rate limits, scoped limits included", () => {
    const w = (usedPercent: number, windowDurationMins: number) => ({
      usedPercent,
      windowDurationMins,
      resetsAt: 1796888296,
    });
    expect(
      codexUsageReport(
        { account: { type: "chatgpt", email: "p@example.com", planType: "prolite" } },
        {
          rateLimits: { limitId: "codex", primary: w(40, 10080), secondary: null },
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              primary: w(40, 10080),
              secondary: null,
              planType: "prolite",
            },
            other: { limitId: "other", limitName: "Spark", primary: w(5, 300), secondary: null },
          },
        },
      ),
    ).toEqual({
      windows: [
        {
          id: "weekly",
          label: "Weekly limit",
          usedPercent: 40,
          resetsAt: "2026-12-10T07:38:16.000Z",
        },
        {
          id: "other-5h",
          label: "5-hour limit (Spark)",
          usedPercent: 5,
          resetsAt: "2026-12-10T07:38:16.000Z",
        },
      ],
      plan: "prolite",
      account: "p@example.com",
    });
    expect(codexUsageReport(undefined, { rateLimits: { primary: null, secondary: null } })).toEqual(
      {
        unsupported: true,
        reason: "Codex reported no usage limits for this login.",
      },
    );
  });
});

describe("Codex decisions", () => {
  it("identifies user input only from the Codex RPC", () => {
    const ask = codexAsk("item/tool/requestUserInput", {
      questions: [{ id: "q", header: "Allow?", options: [{ label: "Approve" }] }],
    });
    expect(ask?.purpose).toBe("question");
    expect(ask?.options[0]).toMatchObject({
      decision: "choice",
      result: { answers: { q: { answers: ["Approve"] } } },
    });
    expect(
      codexAsk("mcpServer/elicitation/request", { mode: "url", url: "https://example.org" }),
    ).not.toHaveProperty("purpose");
  });
  it("preserves MCP elicitation actions without granting form approval", () => {
    const ask = (params: Record<string, unknown>) =>
      codexAsk("mcpServer/elicitation/request", params)?.options.map((o) => [
        o.id,
        o.decision,
        o.result,
      ]);
    const refusals = [
      ["decline", "deny", expect.objectContaining({ action: "decline" })],
      ["cancel", "cancel", expect.objectContaining({ action: "cancel" })],
    ];
    expect(ask({ mode: "form" })).toEqual(refusals);
    expect(ask({ mode: "url", url: "https://example.org" })).toEqual([
      ["accept", "allow", expect.objectContaining({ action: "accept" })],
      ...refusals,
    ]);
  });
  it.each([
    ["item/commandExecution/requestApproval", { command: "echo ok", cwd: "/p" }],
    [
      "item/fileChange/requestApproval",
      {
        threadId: "thr_1",
        turnId: "turn_1",
        itemId: "fc_1",
        grantRoot: "/p",
        fileChanges: { "a.txt": { diff: "+hi" } },
      },
    ],
    ["execCommandApproval", { command: ["echo", "ok"], cwd: "/p" }],
    ["applyPatchApproval", { fileChanges: { "a.txt": { diff: "+hi" } } }],
  ] as const)("keeps decline and abort distinct for %s", (method, params) => {
    const ask = codexAsk(method, params);
    expect(ask?.purpose).toBe("approval");
    const opts = ask?.options;
    const modern = method.startsWith("item/");
    expect(opts?.map((o) => [o.id, o.decision])).toEqual([
      ["accept", "allow"],
      ["accept-session", "allow-session"],
      ["decline", "deny"],
      ["abort", "cancel"],
    ]);
    expect(opts?.[2]?.result).toMatchObject({
      decision: modern ? "decline" : { denied: expect.anything() },
    });
    expect(opts?.[3]?.result).toEqual({ decision: modern ? "cancel" : "abort" });
    expect(opts?.[2]?.label.zh).toContain("继续");
    expect(opts?.[3]?.label.zh).toContain("停止本轮");
  });
});
it.each([
  [{ account: null, requiresOpenaiAuth: true }, false],
  [{ account: null, requiresOpenaiAuth: false }, true],
  [{ account: null }, null],
  [{ requiresOpenaiAuth: true }, null],
  [{ requiresOpenaiAuth: false }, null],
  [{ account: { type: "chatgpt" } }, true],
  [{}, null],
] as const)(
  "gates Codex's first prompt on explicit account evidence %j",
  async (account, expected) => {
    const { m, d, rec } = open({ FAKE_ACCOUNT: JSON.stringify(account) });
    const marker = join(m.dir, "prompt");
    m.env.FAKE_PROMPT = marker;
    expect((await detectAgent("codex", { env: m.env, home: m.dir })).loggedIn).toBe(expected);
    const start = d.start(startOpts(m.dir, "hello"));
    if (expected === false) {
      await expect(start).rejects.toThrow(/codex login/);
      expect(existsSync(marker)).toBe(false);
    } else {
      await start;
      expect((await rec.turn(1)).state).toBe("ended");
      expect(existsSync(marker)).toBe(true);
    }
  },
);

it("keeps a single masked diagnostic from a multiline app-server startup crash", async () => {
  const { d, m } = open();
  const file = join(m.dir, "codex");
  renameSync(file, join(m.dir, "original"));
  writeFileSync(
    file,
    `#!/usr/bin/env node
if (process.argv[2] === "--version") console.log("codex-cli 0.171.0");
else {
  console.error("configuration dump");
  console.error("panic: ya29.fake-token");
  process.exitCode = 1;
}
`,
    { mode: 0o755 },
  );
  await expect(d.start(startOpts(m.dir, "hello"))).rejects.toMatchObject({
    failureCode: "process_exited",
    diagnostic: "panic: [REDACTED]",
  });
});

it.each([{ model: "gpt-hidden" }, { model: "gone" }, { effort: "max" }, {}])(
  "refuses unconfirmed Codex choices %j before opening a thread",
  async (selection) => {
    const { m, d } = open(Object.keys(selection).length ? {} : { FAKE_REFUSE_RPC: "model/list" });
    m.env.FAKE_PROMPT = join(m.dir, "prompt");
    await expect(d.start({ ...startOpts(m.dir, "hello"), ...selection })).rejects.toMatchObject({
      failureCode: "invalid_config",
    });
    expect(existsSync(join(m.dir, "sessions.json"))).toBe(false);
    expect(existsSync(m.env.FAKE_PROMPT)).toBe(false);
    expect(m.starts()).toHaveLength(1);
  },
);

it("lists Codex models once on first start, never on send or resume", async () => {
  const { m, d, rec } = open();
  m.env.FAKE_LISTS = join(m.dir, "lists");
  const opts = startOpts(m.dir, "hello");
  await d.start(opts);
  await rec.turn(1);
  await d.send("again", false);
  await rec.turn(2);
  await d.stop();
  const resumed = new CodexDriver({ env: m.env }, rec.sink);
  try {
    const session = rec.events.find((e) => e.type === "session");
    expect(await resumed.resume(session?.sessionId ?? "", opts)).toBe(true);
    expect(readFileSync(m.env.FAKE_LISTS, "utf8")).toBe("list");
  } finally {
    await resumed.stop();
  }
});

it("rejects a Codex thread that substituted another model", async () => {
  const { m, d, rec } = open({ FAKE_THREAD_MODEL: "other" });
  m.env.FAKE_PROMPT = join(m.dir, "prompt");
  await expect(d.start(startOpts(m.dir, "hello"))).rejects.toMatchObject({
    failureCode: "invalid_config",
  });
  expect(existsSync(m.env.FAKE_PROMPT)).toBe(false);
  expect(rec.types()).not.toContain("session");
});
it("keeps Codex defaults without a model list", async () => {
  const { m, d, rec } = open();
  m.env.FAKE_LISTS = join(m.dir, "lists");
  const { model, effort, ...defaults } = startOpts(m.dir, "hello");
  await d.start(defaults);
  await rec.turn(1);
  expect(existsSync(m.env.FAKE_LISTS)).toBe(false);
});
it.each(["basic", "", "unlisted"])(
  "refuses effort-only Codex choice when thread model %j cannot confirm it",
  async (model) => {
    const { d, m, rec } = open({
      FAKE_THREAD_MODEL: model,
      FAKE_MODELS: JSON.stringify([
        { model: "basic", supportedReasoningEfforts: [] },
        { model: "advanced", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
      ]),
    });
    m.env.FAKE_PROMPT = join(m.dir, "prompt");
    const { model: unused, ...opts } = startOpts(m.dir, "hello");
    await expect(d.start(opts)).rejects.toMatchObject({ failureCode: "invalid_config" });
    expect(rec.types()).not.toContain("session");
    expect(existsSync(m.env.FAKE_PROMPT)).toBe(false);
  },
);
it("refuses an explicit Codex model when thread start omits its model", async () => {
  const { d, m } = open({ FAKE_THREAD_MODEL: "" });
  await expect(d.start(startOpts(m.dir, "hello"))).rejects.toMatchObject({
    failureCode: "invalid_config",
  });
});

it("observes only a correlated start and forgets the child synchronously on stop", async () => {
  const { d, m } = open();
  expect(d.observe()).toBeUndefined();
  let completed: (id: string) => void = () => {
    throw Error("Missing child");
  };
  const start = d.start({
    ...startOpts(m.dir, "hold"),
    launch: {
      ...testLaunch,
      record(child) {
        expect(d.observe()).toBeUndefined();
        completed = (id) => {
          const params = { threadId: `thr_${child.pid}_1`, turn: { id, status: "completed" } };
          child.stdout.emit("data", `${JSON.stringify({ method: "turn/completed", params })}\n`);
        };
      },
    },
  });
  expect(d.observe()).toBeUndefined();
  await start;
  expect(d.observe()).toBe("running");
  completed("earlier");
  expect(d.observe()).toBe("running");
  await d.send("queued", false);
  expect(d.observe()).toBe("running");
  const stop = d.stop();
  completed("turn_1");
  expect(d.observe()).toBeUndefined();
  await stop;
  expect(d.observe()).toBeUndefined();
});

it("withdraws on a blocked request, queued delivery and child loss", async () => {
  const { d, m, rec } = open();
  let crash: () => void = () => {
    throw Error("No child");
  };
  await d.start({
    ...startOpts(m.dir, "ask"),
    launch: {
      ...testLaunch,
      record(child) {
        crash = () => {
          child.kill("SIGKILL");
        };
      },
    },
  });
  const req = await rec.next(isRequest);
  await d.send("queued", false, {
    messageId: "next",
    checkTurn: () => expect(d.observe()).toBeUndefined(),
  });
  expect(d.observe()).toBeUndefined();
  await d.answer(req.requestId, "decline");
  await rec.turn(2);
  expect(d.observe()).toBe("idle");
  const proof = d.resumeEvidence();
  expect(proof?.disposition).toBe("attempt");
  crash();
  await until(() => d.observe() === undefined);
  expect(d.resumeEvidence()).toEqual(proof);
});

describe("queued Codex completions", () => {
  // Let the fixture launch and open its thread. Hold only turn/start replies so the
  // real JSON-RPC parser sees each completion on a known side of the acknowledgement.
  function controlledStart(m: FakeMachine) {
    const settled: (string | undefined)[] = [];
    const d = new CodexDriver({ env: m.env }, (event, id) => {
      if (event.type === "turn") settled.push(id);
    });
    driver = d;
    const starts: { id: number; params: { threadId: string } }[] = [];
    let emit: (frame: unknown) => void;
    const opts = {
      ...startOpts(m.dir, "hold"),
      launch: {
        ...testLaunch,
        record(child: import("node:child_process").ChildProcessWithoutNullStreams) {
          emit = (frame) => child.stdout.emit("data", `${JSON.stringify(frame)}\n`);
          const write = child.stdin.write.bind(child.stdin);
          child.stdin.write = (chunk: string) => {
            const call = JSON.parse(chunk);
            if (call.method !== "turn/start") return write(chunk);
            starts.push(call);
            return true;
          };
        },
      },
    };
    async function next() {
      await until(() => starts.length > 0);
      const start = starts.shift();
      if (!start) throw Error("Missing start");
      const threadId = start.params.threadId;
      return {
        threadId,
        ack(id?: string) {
          emit({ id: start.id, result: { turn: { id, status: "inProgress" } } });
        },
        done(id?: string, thread = threadId) {
          emit({
            method: "turn/completed",
            params: { threadId: thread, turn: { id, status: "completed" } },
          });
        },
      };
    }
    return { d, opts, next, settled };
  }

  async function queue() {
    machine = fakeMachine(["codex"]);
    const peer = controlledStart(machine);
    const started = peer.d.start(peer.opts);
    const first = await peer.next();
    first.ack("t1");
    await started;
    await peer.d.send("queued", false, { messageId: "m2" });
    first.done("t1");
    const second = await peer.next();
    expect(second.threadId).toBe(first.threadId);
    expect(peer.settled).toEqual(["m1"]);
    return { ...peer, first, second, m: machine };
  }

  it.each(["before", "after", "foreign", "none"])(
    "settles the successor only on its own completion (replay: %s)",
    async (order) => {
      const { first, second, settled, d } = await queue();
      if (order === "before") first.done("t1");
      if (order === "foreign") first.done("other-turn", "other");
      expect(settled).toEqual(["m1"]);
      second.ack("t2");
      if (order === "after") first.done("t1");
      expect(settled).toEqual(["m1"]);
      expect(d.observe()).toBe("running");
      second.done("t2");
      second.done("t2");
      expect(settled).toEqual(["m1", "m2"]);
      expect(d.observe()).toBe("idle");
    },
  );

  it.each(["t2", undefined])("accepts an immediate successor completion with id %j", async (id) => {
    const { second, settled } = await queue();
    second.done(id);
    expect(settled).toEqual(["m1", "m2"]);
    second.ack(id);
    expect(settled).toEqual(["m1", "m2"]);
  });

  it("uses an acknowledged turn ID even if the preceding turn used the same ID", async () => {
    const { second, settled } = await queue();
    second.ack("t1");
    second.done("t1");
    expect(settled).toEqual(["m1", "m2"]);
  });

  it("allows a new process resuming the same thread to reuse turn IDs", async () => {
    const { d, second, m } = await queue();
    second.ack("t2");
    second.done("t2");
    await d.stop();
    const resumed = controlledStart(m);
    expect(await resumed.d.resume(second.threadId, resumed.opts)).toBe(true);
    const sent = resumed.d.send("new process", false, { messageId: "m3" });
    const next = await resumed.next();
    expect(next.threadId).toBe(second.threadId);
    next.done("t2");
    next.ack("t2");
    await sent;
    expect(resumed.settled).toEqual(["m3"]);
  });
});

it.each(["current", "legacy"])(
  "ignores a previous completion in the chunk acknowledging the next turn (%s)",
  async (version) => {
    const { d, m, rec } = open({ FAKE_REPLAY_COMPLETION: version });
    await d.start(startOpts(m.dir, "hello"));
    await rec.turn(1);
    await d.send("ask", false);
    const request = await rec.next(isRequest);
    expect(rec.turns()).toHaveLength(1);
    expect(await d.answer(request.requestId, "decline")).toBe(true);
    expect(await rec.turn(2)).toMatchObject({ state: "ended" });
    expect(d.observe()).toBe(version === "current" ? "idle" : undefined);
  },
);

it("ignores another thread's completion but accepts a legacy completion without a thread", async () => {
  const { d, m, rec } = open();
  let complete: (threadId?: string) => void = () => {
    throw Error("Missing child");
  };
  await d.start({
    ...startOpts(m.dir, "hold"),
    launch: {
      ...testLaunch,
      record(child) {
        complete = (threadId) => {
          const params = { threadId, turn: { id: "turn_1", status: "completed" } };
          child.stdout.emit("data", `${JSON.stringify({ method: "turn/completed", params })}\n`);
        };
      },
    },
  });
  complete("another-thread");
  expect(rec.turns()).toHaveLength(0);
  expect(d.observe()).toBe("running");
  complete();
  expect(rec.turns()).toHaveLength(1);
  expect(d.observe()).toBeUndefined();
});

it.each([
  [{}, "attempt"],
  [{ ephemeral: true, path: null }, "new_conversation"],
  [{ path: null }, undefined],
  [{ path: "/" }, undefined],
  [{ path: "/x\0y" }, undefined],
  [{ path: "/x/../y" }, undefined],
  [{ path: "/x/" }, undefined],
  [{ cwd: "/different" }, undefined],
  [{ ephemeral: null }, undefined],
] as const)(
  "requires a completed Codex exchange and explicit thread storage evidence %j",
  async (fields, disposition) => {
    const { d, m, rec } = open({ FAKE_THREAD_FIELDS: JSON.stringify(fields) });
    await d.start(startOpts(m.dir, "hello"));
    await rec.turn(1);
    const sessionId = rec.events.find((e) => e.type === "session")?.sessionId;
    expect(d.resumeEvidence()).toEqual(
      disposition ? { sessionId, cwd: m.dir, disposition } : undefined,
    );
    await d.send("hold", false);
    expect(d.resumeEvidence()).toBeUndefined();
  },
);

it.each([
  { turns: [{ id: "prior", status: "completed" }] },
  { turns: null },
  { turns: {} },
  { turns: "unknown" },
  { turns: [], preview: "previous prompt" },
  { turns: [], forkedFromId: "previous" },
  { turns: [], attachedToThreadId: "previous" },
  { turns: [], status: { type: "active" } },
  { turns: [], error: { message: "failure" } },
  { turns: [], threadId: "other" },
  { turns: [], cwd: "/different" },
])("keeps chat without first reply evidence on contradictory thread/start %j", async (fields) => {
  const { d, m, rec } = open({ FAKE_THREAD_FIELDS: JSON.stringify(fields) });
  await d.start(startOpts(m.dir, "hello"));
  expect(await rec.turn(1)).toEqual({ type: "turn", state: "ended" });
  expect(rec.messages()).toEqual(["echo: hello"]);
  expect(d.observe()).toBe("idle");
});

it("accepts an explicitly empty idle thread", async () => {
  const { d, m, rec } = open({
    FAKE_THREAD_FIELDS: JSON.stringify({
      turns: [],
      preview: "",
      forkedFromId: null,
      attachedToThreadId: null,
      parentThreadId: null,
      status: { type: "idle" },
    }),
  });
  await d.start(startOpts(m.dir, "hello"));
  expect(await rec.turn(1)).toHaveProperty("replyMessageId", expect.any(String));
});

describe("Codex terminal evidence", () => {
  // Keep the fixture launch and real JSON-RPC parser. Take over only turn RPCs to control
  // notification order, including multiple frames delivered by one stdout callback.
  function controlled() {
    machine = fakeMachine(["codex"], {});
    const cwd = machine.dir;
    const rec = new Recorder();
    const ids: (string | undefined)[] = [];
    const d = new CodexDriver({ env: machine.env }, (event, id) => {
      if (event.type === "turn") ids.push(id);
      rec.sink(event);
    });
    driver = d;
    const calls: { id: number; method: string; params: { threadId: string } }[] = [];
    let raw = (_chunk: string): void => {
      throw Error("No child");
    };
    let emit = (..._frames: unknown[]): void => {
      throw Error("No child");
    };
    let exit = (): void => {
      throw Error("No child");
    };
    const start = () =>
      d.start({
        ...startOpts(cwd, "hold"),
        launch: {
          ...testLaunch,
          record(child) {
            raw = (chunk) => {
              child.stdout.emit("data", chunk);
            };
            emit = (...frames) => {
              child.stdout.emit("data", frames.map((f) => `${JSON.stringify(f)}\n`).join(""));
            };
            exit = () => {
              child.kill();
            };
            const write = child.stdin.write.bind(child.stdin);
            child.stdin.write = (chunk: string) => {
              const call = JSON.parse(chunk);
              if (!call.method?.startsWith("turn/")) return write(chunk);
              calls.push(call);
              return true;
            };
          },
        },
      });
    const next = async (method = "turn/start") => {
      await until(() => calls.length > 0);
      const call = calls.shift();
      if (!call) throw Error("No matching RPC");
      expect(call.method).toBe(method);
      return call;
    };
    return {
      rec,
      d,
      ids,
      start,
      next,
      raw: (chunk: string) => raw(chunk),
      emit: (...frames: unknown[]) => emit(...frames),
      exit: () => exit(),
    };
  }
  const ack = (id: number, turnId = "t", status = "inProgress") => ({
    id,
    result: { turn: { id: turnId, status } },
  });
  const sample = (
    threadId: string | undefined,
    used: unknown = 310,
    total: unknown = 9500,
    turnId = "t",
  ) => ({
    method: "thread/tokenUsage/updated",
    params: {
      threadId,
      turnId,
      tokenUsage: {
        last: { totalTokens: used },
        total: { totalTokens: 520 },
        modelContextWindow: total,
      },
    },
  });
  const done = (threadId?: string, status = "completed", id = "t") => ({
    method: "turn/completed",
    params: { threadId, turn: { id, status } },
  });
  const window = { used: 310, total: 9500 };
  const steer = (messageId: string) => ({ messageId, checkSteer() {} });
  async function begin() {
    const peer = controlled();
    const started = peer.start();
    const {
      id,
      params: { threadId },
    } = await peer.next();
    return { ...peer, started, id, threadId };
  }

  const reply = (threadId: string, turnId = "t", id = "msg_1") => ({
    method: "item/completed",
    params: { threadId, turnId, item: { type: "agentMessage", id, text: "OK_1" } },
  });

  it.each(["normal", "stream", "wrong input", "wrong summary"])(
    "binds only the emitted first reply with matching Codex summary (%s)",
    async (mode) => {
      const { started, id, threadId, emit, rec, ids } = await begin();
      const binding = { threadId, turnId: "t" };
      const turn = {
        id: "t",
        rootTurnId: "t",
        status: "inProgress",
        items: [],
        itemsView: "notLoaded",
      };
      const input = {
        type: "userMessage",
        id: "user",
        content: [
          { type: "text", text: mode === "wrong input" ? "hold " : "hold", text_elements: [] },
        ],
      };
      const message = reply(threadId);
      const item = message.params.item;
      const summary = mode === "wrong summary" ? { ...item, text: "other" } : item;
      emit(
        { id, result: { turn } },
        { method: "turn/started", params: { threadId, turn } },
        { method: "item/started", params: { ...binding, item: input } },
        { method: "item/completed", params: { ...binding, item: input } },
        { method: "item/started", params: { ...binding, item: { ...item, text: "" } } },
        ...(mode === "stream"
          ? ["OK_", "1"].map((delta) => ({
              method: "item/agentMessage/delta",
              params: { ...binding, itemId: item.id, delta },
            }))
          : []),
        message,
        sample(threadId),
        {
          method: "turn/completed",
          params: {
            threadId,
            turn: {
              ...turn,
              status: "completed",
              itemsView: "summary",
              items: [summary],
            },
          },
        },
        done(threadId),
      );
      await started;
      expect(ids).toEqual(["m1"]);
      expect(rec.messages()).toEqual(["OK_1"]);
      const messageId = rec.events.find((e) => e.type === "message")?.messageId;
      expect(messageId).toMatch(/-msg_1$/);
      const terminal = await rec.turn(1);
      expect(terminal).toEqual({
        type: "turn",
        state: "ended",
        contextWindow: window,
        ...(!mode.startsWith("wrong") && { replyMessageId: messageId }),
      });
      expect(toExternalEvents(terminal, { treeId: "tree", turnId: "m1" })).toEqual([
        {
          type: "external_turn",
          payload: { treeId: "tree", turnId: "m1", state: "ended", contextWindow: window },
        },
      ]);
    },
  );

  it.each([
    "foreign item",
    "duplicate",
    "wrong ack",
    "interrupted",
    "failed",
    "retry",
    "foreign completion",
  ])("keeps normal terminal handling without evidence for %s", async (mode) => {
    const { started, id, threadId: t, emit, rec } = await begin();
    emit(ack(id, "t", mode === "wrong ack" ? "unknown" : "inProgress"));
    if (mode === "retry") emit({ method: "error", params: { willRetry: true } });
    if (mode === "foreign item") emit(reply("else", "t", "other"));
    if (mode === "duplicate") emit(reply(t));
    if (mode === "foreign completion") emit(done(t, "completed", "other"));
    emit(reply(t), done(t, mode === "interrupted" || mode === "failed" ? mode : "completed"));
    await started;
    expect(rec.turns()).toHaveLength(1);
    expect(rec.turns()[0]?.state).toBe(mode === "failed" ? "failed" : "ended");
    expect(rec.turns()[0]).not.toHaveProperty("replyMessageId");
  });

  it.each(["pending", "refused", "wrong ack", "queued"])(
    "discards evidence before another input (%s), including on the successor",
    async (mode) => {
      const { started, id, threadId: t, emit, rec, d, next, ids } = await begin();
      emit(ack(id), reply(t));
      await started;
      const sending = d.send("more", false, mode === "queued" ? { messageId: "m2" } : steer("m2"));
      if (mode !== "queued") {
        const call = await next("turn/steer");
        if (mode === "pending") emit(done(t), { id: call.id, result: { turnId: "t" } });
        if (mode === "refused") emit({ id: call.id, error: { code: 1, message: "late" } });
        if (mode === "wrong ack") emit({ id: call.id, result: { turnId: "wrong" } });
      }
      if (mode === "wrong ack") await expect(sending).rejects.toThrow("did not confirm");
      else await sending;
      if (mode !== "pending") emit(done(t));
      if (mode === "refused" || mode === "queued") {
        emit(
          ack((await next()).id, "next"),
          reply(t, "next", "later"),
          done(t, "completed", "next"),
        );
      }
      expect(ids).toEqual(mode === "wrong ack" ? ["m1"] : ["m1", "m2"]);
      for (const terminal of rec.turns()) expect(terminal).not.toHaveProperty("replyMessageId");
    },
  );

  it.each([
    "oversized first item",
    "malformed first item",
    "malformed error",
    "duplicate ack",
    "before ack",
    "handler failure",
    "request-shaped error",
  ])("continues chat but abandons proof on %s", async (mode) => {
    const { started, id, threadId: t, emit, raw, rec, d } = await begin();
    if (mode === "before ack") raw("null\n");
    emit(ack(id));
    const first = JSON.stringify(reply(t, "t", "first"));
    switch (mode) {
      case "oversized first item":
        raw(first.replace("OK_1", "a".repeat(32 * 1024 * 1024)));
        raw("\n");
        break;
      case "malformed first item":
        raw(`${first.slice(0, -1)}\n`);
        break;
      case "malformed error":
        raw('{"method":"error","params":\n');
        break;
      case "request-shaped error":
        emit({ id: 999, method: "error", params: { threadId: t, turnId: "t" } });
        await d.answer((await rec.next(isRequest)).requestId, "decline");
        break;
      case "duplicate ack":
        emit(ack(id, "conflicting"));
        break;
      case "handler failure": {
        const sink = rec.sink;
        Reflect.set(rec, "sink", () => {
          throw Error("dropped frame");
        });
        emit({
          method: "item/agentMessage/delta",
          params: { threadId: t, turnId: "t", itemId: "msg_1", delta: "OK_1" },
        });
        Reflect.set(rec, "sink", sink);
        break;
      }
    }
    emit(reply(t), sample(t), done(t));
    await started;
    expect(rec.messages()).toEqual(["OK_1"]);
    expect(rec.turns()).toEqual([{ type: "turn", state: "ended", contextWindow: window }]);
  });

  it.each(["foreign", "prior", "empty"])(
    "matches thread/started against the fresh launch (%s)",
    async (mode) => {
      const { started, id, threadId: t, emit, rec } = await begin();
      const thread = {
        id: mode === "foreign" ? "other" : t,
        turns: mode === "prior" ? [{ id: "previous" }] : [],
      };
      emit({ method: "thread/started", params: { thread } }, ack(id), reply(t), done(t));
      await started;
      expect(rec.messages()).toEqual(["OK_1"]);
      const terminal = await rec.turn(1);
      if (mode === "empty") expect(terminal).toHaveProperty("replyMessageId", expect.any(String));
      else expect(terminal).toEqual({ type: "turn", state: "ended" });
    },
  );

  it("never retries the first exchange after a failed start", async () => {
    const { started, id, threadId: t, emit, rec, d, next } = await begin();
    emit({ id, error: { code: 1, message: "refused" } });
    await expect(started).rejects.toThrow();
    const sent = d.send("hold", false, { messageId: "m1" });
    emit(ack((await next()).id), reply(t), done(t));
    await sent;
    expect(rec.turns()).toEqual([{ type: "turn", state: "ended" }]);
  });

  it("selects only the final matching last count in the start chunk, with no raw provider fields", async () => {
    const { started, id, threadId: t, emit, rec, ids } = await begin();
    emit(
      ack(id),
      sample(t, 12),
      sample(t),
      sample(undefined, 70),
      sample("else", 90),
      sample(t, 80, 100, "goal"),
      done(t, "completed", "goal"),
      done(t),
      done(t),
    );
    await started;
    expect(rec.turns()).toEqual([{ type: "turn", state: "ended", contextWindow: window }]);
    expect(ids).toEqual(["m1"]);
  });
  it("rejects stale readings on unbound, interrupted or unknown completions and invalid samples", async () => {
    const { started, id, threadId: t, emit, rec, d, next } = await begin();
    emit(sample(t), ack(id), done(t));
    await started;
    const cases = [
      [sample(t), done()],
      [sample(t), done(t, "interrupted")],
      [sample(t), done(t, "other")],
      [sample(t), done(t, "failed")],
      [
        sample(t),
        {
          method: "turn/completed",
          params: {
            threadId: t,
            turn: { id: "t", status: "completed", error: { message: "ambiguous" } },
          },
        },
      ],
      [sample(t), sample(t, -1)],
      [sample(t), sample(t, "0")],
      [sample(t), sample(t, 1, 0)],
      [sample(t), sample(t, 2.5)],
      [sample(t), sample(t, 2, 2 ** 54)],
      [sample(t), { method: "thread/tokenUsage/updated", params: { threadId: t, turnId: "t" } }],
      [sample(t), { method: "thread/compacted", params: { threadId: t, turnId: "t" } }],
      ...["item/started", "item/completed"].map((method) => [
        sample(t),
        {
          method,
          params: { threadId: t, turnId: "t", item: { id: "x", type: "contextCompaction" } },
        },
      ]),
      [
        sample(t),
        {
          method: "error",
          params: { threadId: t, turnId: "t", error: { message: "oops" }, willRetry: false },
        },
      ],
    ];
    for (const frames of cases) {
      const sent = d.send("again", false, { messageId: "m2" });
      emit(ack((await next()).id), ...frames, done(t));
      await sent;
    }
    const legacy = d.send("legacy", false, { messageId: "m3" });
    emit(ack((await next()).id, "t", "unknown"), sample(t), done(t));
    await legacy;
    expect(rec.turns()).toHaveLength(cases.length + 2);
    for (const terminal of rec.turns()) expect(terminal).not.toHaveProperty("contextWindow");
  });
  it("retains zero and overage and accepts fresh readings after compaction", async () => {
    const { started, id, threadId: t, emit, rec, d, next } = await begin();
    emit(
      ack(id),
      sample(t),
      { method: "thread/compacted", params: { threadId: t, turnId: "t" } },
      sample(t, 0),
      done(t),
    );
    await started;
    const sent = d.send("more", false, { messageId: "m2" });
    emit(ack((await next()).id, "next"), sample(t, 10, 9, "next"), done(t, "completed", "next"));
    await sent;
    expect(rec.turns()).toMatchObject([
      { contextWindow: { used: 0, total: 9500 } },
      { contextWindow: { used: 10, total: 9 } },
    ]);
  });
  it("binds both timely and late steer acknowledgements before a queued successor", async () => {
    const { started, id, threadId: t, emit, rec, d, next, ids } = await begin();
    emit(ack(id), sample(t));
    await started;
    const early = d.send("early", false, steer("m2"));
    emit({ id: (await next("turn/steer")).id, result: { turnId: "t" } });
    await early;
    const late = d.send("late", false, steer("m3"));
    const rpc = await next("turn/steer");
    await d.send("queue", false, { messageId: "m4" });
    emit(done(t));
    emit(ack((await next()).id, "next"), sample(t, 15, 20, "next"), done(t), sample(t), {
      id: rpc.id,
      result: { turnId: "t" },
    });
    await late;
    emit(done(t, "completed", "next"));
    expect(ids).toEqual(["m1", "m2", "m3", "m4"]);
    expect(rec.turns()).toMatchObject(
      [window, window, window, { used: 15, total: 20 }].map((contextWindow) => ({ contextWindow })),
    );
    expect(rec.turns()[0]).toBe(rec.turns()[2]);
    expect(Object.isFrozen(rec.turns()[0])).toBe(true);
    expect(Object.isFrozen(rec.turns()[0]?.contextWindow)).toBe(true);
  });
  it("never gives a refused or wrongly acknowledged steer the completed reading", async () => {
    const { started, id, threadId: t, emit, rec, d, next, ids } = await begin();
    emit(ack(id), sample(t));
    await started;
    const bad = d.send("wrong", false, steer("bad"));
    emit({ id: (await next("turn/steer")).id, result: { turnId: "other" } });
    await expect(bad).rejects.toThrow("did not confirm");
    const late = d.send("late", false, steer("m2"));
    emit(done(t), { id: (await next("turn/steer")).id, error: { code: 1, message: "late" } });
    emit(ack((await next()).id, "next"), done(t, "completed", "next"));
    await late;
    expect(ids).toEqual(["m1", "m2"]);
    expect(rec.turns()[0]).toHaveProperty("contextWindow", window);
    expect(rec.turns()[1]).not.toHaveProperty("contextWindow");
  });
  it.each([true, false])(
    "invalidates before interrupt, even on racing success (pre-ack %s)",
    async (pre) => {
      const { started, id, threadId: t, emit, rec, d, next } = await begin();
      if (!pre) {
        emit(ack(id), sample(t));
        await started;
      }
      const interrupt = d.send("next", true, { messageId: "m2" });
      if (pre) emit(ack(id));
      else emit({ id: (await next("turn/interrupt")).id, result: {} });
      emit(reply(t), sample(t), done(t));
      await started;
      emit(ack((await next()).id, "next"), done(t, "completed", "next"));
      await interrupt;
      expect(rec.turns()).toEqual(Array(2).fill({ type: "turn", state: "ended" }));
    },
  );
  it("never transfers a sample when the bound thread changes", async () => {
    const { started, id, threadId: t, emit, rec, d } = await begin();
    emit(ack(id), reply(t), sample(t));
    await started;
    Reflect.set(d, "sessionId", "new");
    emit(done("new"));
    expect(rec.turns()).toEqual([{ type: "turn", state: "ended" }]);
  });

  it("keeps a cancelled approval from donating usage to a racing success", async () => {
    const { started, id, threadId: t, emit, rec, d } = await begin();
    emit(ack(id), sample(t), {
      method: "item/fileChange/requestApproval",
      id: 900,
      params: { threadId: t, turnId: "t" },
    });
    await started;
    const req = await rec.next(isRequest);
    await d.answer(req.requestId, "abort");
    emit(reply(t), sample(t), done(t));
    expect(rec.turns()).toEqual([{ type: "turn", state: "ended" }]);
  });

  it("discards a reading when the peer exits", async () => {
    const { started, id, threadId: t, emit, rec, exit } = await begin();
    emit(ack(id), reply(t), sample(t));
    await started;
    exit();
    expect(await rec.turn(1)).toMatchObject({ state: "failed" });
    emit(done(t));
    expect(rec.turns()).toHaveLength(1);
    expect(rec.turns()[0]).not.toHaveProperty("replyMessageId");
    expect(rec.turns()[0]).not.toHaveProperty("contextWindow");
  });
  it("ignores a replaced peer in the same epoch and late messages after stop", async () => {
    const { started, id, threadId: t, emit, rec, d, next } = await begin();
    emit(ack(id), reply(t));
    await started;
    // Simulate replacement without a second launch (real drivers require fresh admission).
    const old = Reflect.get(d, "peer");
    Reflect.set(d, "peer", {});
    emit(sample(t), done(t));
    Reflect.set(d, "peer", old);
    expect(rec.turns()).toHaveLength(0);
    emit(done(t));
    expect(rec.turns()[0]).not.toHaveProperty("contextWindow");
    expect(rec.turns()[0]).not.toHaveProperty("replyMessageId");
    const last = d.send("last", false);
    emit(ack((await next()).id), sample(t));
    await last;
    const stopped = d.stop();
    emit(done(t));
    await stopped;
    expect(rec.turns()).toHaveLength(1);
  });
});

it("withdraws running evidence before a queued Codex request reaches session processing", async () => {
  const { d, m } = open();
  const changes: unknown[] = [];
  let request!: () => void;
  await d.start({
    ...startOpts(m.dir, "hold"),
    launch: {
      ...testLaunch,
      observationChanged: () => changes.push(d.observe()),
      record(child) {
        request = () => {
          const frame = {
            jsonrpc: "2.0",
            id: "late",
            method: "item/commandExecution/requestApproval",
            params: { command: "pwd", cwd: m.dir },
          };
          child.stdout.emit("data", `${JSON.stringify(frame)}\n`);
        };
      },
    },
  });
  await d.send("queued", false);
  expect(changes).toEqual(["running"]);
  request();
  expect(d.observe()).toBeUndefined();
  expect(changes).toEqual(["running", undefined]);
});
