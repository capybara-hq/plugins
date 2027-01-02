import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EXTERNAL_EVENT_LIMITS,
  externalReviewDigest,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { descriptors } from "../../../daemon/agents/index.js";
import type { AcpDescriptor } from "../../../daemon/agents/types.js";
import { AcpDriver } from "../../../daemon/drivers/acp.js";
import {
  answerLiveApproval,
  createLiveApproval,
  type LiveApprovalEntry,
} from "../../../daemon/drivers/approval-review.js";
import { ClaudeDriver } from "../../../daemon/drivers/claude.js";
import { CodexDriver, codexAsk } from "../../../daemon/drivers/codex.js";
import { toExternalEvents } from "../../../daemon/events.js";
import type { DriverEvent } from "../../../daemon/protocol.js";
import { fakeMachine, isRequest, Recorder, testLaunch, until } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

const binding = { treeId: "tree-1", turnId: "turn-1" };
const futureExpiry = () => Date.now() + 60_000;

function readWireLines(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Counts positive, negative, and question wire callbacks separately for Codex. */
function classifyCodexWire(lines: Record<string, unknown>[]) {
  const responses = lines.filter((m) => m.method === undefined && m.result !== undefined);
  const positive: Record<string, unknown>[] = [];
  const negative: Record<string, unknown>[] = [];
  const question: Record<string, unknown>[] = [];
  for (const m of responses) {
    const r = m.result as Record<string, unknown>;
    if ("answers" in r) {
      question.push(m);
      continue;
    }
    if (
      r.decision === "accept" ||
      r.decision === "acceptForSession" ||
      r.decision === "approved" ||
      r.decision === "approved_for_session" ||
      r.action === "accept" ||
      (r.permissions && Object.keys(r.permissions as Record<string, unknown>).length > 0)
    ) {
      positive.push(m);
      continue;
    }
    if (
      r.decision === "decline" ||
      r.decision === "cancel" ||
      r.decision === "abort" ||
      (typeof r.decision === "object" && r.decision !== null && "denied" in r.decision) ||
      r.action === "decline" ||
      r.action === "cancel" ||
      (r.permissions && Object.keys(r.permissions as Record<string, unknown>).length === 0)
    ) {
      negative.push(m);
    }
  }
  return { positive, negative, question, errors: lines.filter((m) => m.error !== undefined) };
}

/** Counts positive and negative wire callbacks separately for Claude. */
function classifyClaudeWire(lines: Record<string, unknown>[]) {
  const responses = lines.filter((m) => m.type === "control_response");
  const positive = responses.filter(
    (m) =>
      (m.response as { response?: { behavior?: string } } | undefined)?.response?.behavior ===
      "allow",
  );
  const negative = responses.filter(
    (m) =>
      (m.response as { response?: { behavior?: string } } | undefined)?.response?.behavior ===
      "deny",
  );
  return { positive, negative, question: [] as Record<string, unknown>[] };
}

/** Counts positive, negative, and question wire callbacks separately for ACP. */
function classifyAcpWire(
  lines: Record<string, unknown>[],
  questionOptionIds: ReadonlySet<string> = new Set(),
) {
  const responses = lines.filter((m) => m.method === undefined && m.result !== undefined);
  const positive: Record<string, unknown>[] = [];
  const negative: Record<string, unknown>[] = [];
  const question: Record<string, unknown>[] = [];
  for (const m of responses) {
    const outcome = (m.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)
      ?.outcome;
    if (!outcome) continue;
    if (outcome.outcome === "cancelled") {
      negative.push(m);
      continue;
    }
    if (outcome.outcome === "selected") {
      const optId = outcome.optionId ?? "";
      if (questionOptionIds.has(optId)) question.push(m);
      else if (/reject|cancel|deny/i.test(optId)) negative.push(m);
      else positive.push(m);
    }
  }
  return { positive, negative, question };
}

function makeScriptedCodexPeer(
  frames: Array<Record<string, unknown>>,
  opts: { now?: () => number; threadId?: string; turnId?: string; waitForAnswers?: number } = {},
) {
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "codex-wire.jsonl");
  const scriptPath = join(machine.dir, "codex");
  const threadId = opts.threadId ?? "thr_A";
  const turnId = opts.turnId ?? "turn_T";
  const waitForAnswers = opts.waitForAnswers ?? 999;
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write("codex-cli 0.171.0-alpha.13.2\\n");
  process.exit(0);
}
const wire = ${JSON.stringify(wirePath)};
const frames = ${JSON.stringify(frames)};
const threadId = ${JSON.stringify(threadId)};
const turnId = ${JSON.stringify(turnId)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
let answered = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  appendFileSync(wire, JSON.stringify(m) + "\\n");
  if (m.method === "initialize") {
    send({ id: m.id, result: { userAgent: "fake", codexHome: "/nowhere", platformFamily: "unix", platformOs: "macos" } });
    return;
  }
  if (m.method === "account/read") {
    send({ id: m.id, result: { account: { type: "chatgpt", email: "person@example.test", planType: "pro", workspaceName: null }, userId: "u", requiresOpenaiAuth: true } });
    return;
  }
  if (m.method === "model/list") {
    send({ id: m.id, result: { data: [{ id: "gpt-fake", model: "gpt-fake", displayName: "GPT Fake", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }], nextCursor: null } });
    return;
  }
  if (m.method === "thread/start") {
    send({ id: m.id, result: { thread: { id: threadId, cwd: m.params.cwd, ephemeral: false }, model: "gpt-fake", cwd: m.params.cwd } });
    return;
  }
  if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    for (const f of frames) send(f);
    return;
  }
  if (m.method === undefined) {
    answered += 1;
    if (answered >= ${waitForAnswers}) {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null, items: [] } } });
    }
  }
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const rec = new Recorder();
  const driver = new CodexDriver(
    { env: machine.env, ...(opts.now ? { now: opts.now } : {}) },
    rec.sink,
  );
  cleanups.push(async () => {
    await driver.stop();
    machine.remove();
  });
  let injectFrame: ((frame: Record<string, unknown>) => void) | undefined;
  const start = () =>
    driver.start({
      launch: {
        ...testLaunch,
        record(child) {
          injectFrame = (frame) => child.stdout.emit("data", `${JSON.stringify(frame)}\n`);
        },
      },
      initiator: "person",
      conversationId: "c1",
      cwd: machine.dir,
      text: "go",
      messageId: "m1",
      model: "gpt-fake",
      effort: "high",
      mode: "default",
    });
  return {
    machine,
    driver,
    rec,
    start,
    inject: (frame: Record<string, unknown>) => {
      if (!injectFrame) throw new Error("process not started");
      injectFrame(frame);
    },
    wire: () => readWireLines(wirePath),
    counts: () => classifyCodexWire(readWireLines(wirePath)),
  };
}

function makeScriptedClaudePeer(
  frames: Array<Record<string, unknown>>,
  opts: { now?: () => number; waitForAnswers?: number } = {},
) {
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "claude-wire.jsonl");
  const scriptPath = join(machine.dir, "claude");
  const waitForAnswers = opts.waitForAnswers ?? 999;
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write("2.1.325 (Claude Code)\\n");
  process.exit(0);
}
const wire = ${JSON.stringify(wirePath)};
const frames = ${JSON.stringify(frames)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
let answered = 0;
let sessionId = argv[argv.indexOf("--session-id") + 1] ?? "s1";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  appendFileSync(wire, JSON.stringify(m) + "\\n");
  if (m.type === "control_request" && m.request?.subtype === "initialize") {
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: m.request_id,
        response: {
          models: [{ value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["high"] }],
          account: { email: "person@example.test", subscriptionType: "max" },
        },
      },
    });
    return;
  }
  if (m.type === "user") {
    send({ type: "system", subtype: "init", session_id: sessionId, model: "sonnet" });
    for (const f of frames) send(f);
    return;
  }
  if (m.type === "control_response") {
    answered += 1;
    if (answered >= ${waitForAnswers}) {
      send({ type: "result", subtype: "success", is_error: false, result: "done", session_id: sessionId });
    }
  }
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const rec = new Recorder();
  const driver = new ClaudeDriver(
    { env: machine.env, ...(opts.now ? { now: opts.now } : {}) },
    rec.sink,
  );
  cleanups.push(async () => {
    await driver.stop();
    machine.remove();
  });
  let injectFrame: ((frame: Record<string, unknown>) => void) | undefined;
  const start = () =>
    driver.start({
      launch: {
        ...testLaunch,
        record(child) {
          injectFrame = (frame) => child.stdout.emit("data", `${JSON.stringify(frame)}\n`);
        },
      },
      initiator: "person",
      conversationId: "c1",
      cwd: machine.dir,
      text: "go",
      messageId: "m1",
      model: "sonnet",
      effort: "high",
      mode: "manual",
    });
  return {
    machine,
    driver,
    rec,
    start,
    inject: (frame: Record<string, unknown>) => {
      if (!injectFrame) throw new Error("process not started");
      injectFrame(frame);
    },
    wire: () => readWireLines(wirePath),
    counts: () => classifyClaudeWire(readWireLines(wirePath)),
  };
}

function makeScriptedAcpPeer(
  descriptor: AcpDescriptor,
  requests: Array<{
    id: number | string;
    toolCall: Record<string, unknown>;
    options: Array<Record<string, unknown>>;
    sessionId?: string;
  }>,
  opts: { now?: () => number; questionOptionIds?: ReadonlySet<string> } = {},
) {
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "acp-wire.jsonl");
  const scriptPath = join(machine.dir, descriptor.binary);
  const versionLine =
    descriptor.kind === "copilot"
      ? `GitHub Copilot CLI ${descriptor.minVersion}`
      : descriptor.minVersion;
  const offered = descriptor.kind === "copilot" ? ["agent", "plan"] : ["default", "plan"];
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  process.stdout.write(${JSON.stringify(versionLine)} + "\\n");
  process.exit(0);
}
if (argv[0] === "login") process.exit(0);
const wire = ${JSON.stringify(wirePath)};
const requests = ${JSON.stringify(requests)};
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const rl = createInterface({ input: process.stdin });
let promptId;
let answered = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  appendFileSync(wire, JSON.stringify(m) + "\\n");
  if (m.method === "initialize") {
    send({
      id: m.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: ${JSON.stringify(descriptor.label)} },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (m.method === "session/new") {
    send({
      id: m.id,
      result: {
        sessionId: "acp_1",
        modes: {
          currentModeId: ${JSON.stringify(offered[0])},
          availableModes: ${JSON.stringify(offered.map((id) => ({ id })))},
        },
        models: { availableModels: [{ modelId: "m1" }] },
      },
    });
    return;
  }
  if (m.method === "session/set_mode" || m.method === "session/set_model") {
    send({ id: m.id, result: {} });
    return;
  }
  if (m.method === "session/prompt") {
    promptId = m.id;
    for (const r of requests) {
      send({
        id: r.id,
        method: "session/request_permission",
        params: { sessionId: r.sessionId ?? "acp_1", toolCall: r.toolCall, options: r.options },
      });
    }
    return;
  }
  if (m.method === undefined && promptId !== undefined) {
    answered += 1;
    if (answered >= requests.length) {
      send({ id: promptId, result: { stopReason: "end_turn" } });
    }
  }
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const rec = new Recorder();
  const driver = new AcpDriver(
    descriptor,
    { env: machine.env, ...(opts.now ? { now: opts.now } : {}) },
    rec.sink,
  );
  cleanups.push(async () => {
    await driver.stop();
    machine.remove();
  });
  const start = () =>
    driver.start({
      launch: { ...testLaunch, async persist() {} },
      initiator: "person",
      conversationId: "c1",
      cwd: machine.dir,
      text: "go",
      messageId: "m1",
      mode: "default",
    });
  return {
    machine,
    driver,
    rec,
    start,
    wire: () => readWireLines(wirePath),
    counts: () => classifyAcpWire(readWireLines(wirePath), opts.questionOptionIds),
  };
}

describe("review findings regressions (items 1-10, I)", () => {
  // Finding 1 (Rule B): Codex resolved notification, thread/turn ownership, same RPC ID unsupported method
  it("1. closes Codex request on serverRequest/resolved and rejects late approval with 0 positive callbacks", async () => {
    const peer = makeScriptedCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          itemId: "i",
          command: "echo hi",
          cwd: "/repo",
        },
      },
    ]);
    await peer.start();
    const req = await peer.rec.next(isRequest);
    if (!req.review?.complete) throw new Error("expected complete review");
    peer.inject({ method: "serverRequest/resolved", params: { threadId: "thr_A", requestId: 1 } });
    expect(peer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: req.requestId,
      reason: "cancelled",
    });
    expect(
      await peer.driver.answer(req.requestId, "accept", {
        decision: "allow",
        digest: req.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer.counts().positive).toHaveLength(0);
  });

  it("1. refuses Codex requests from foreign thread B or old turn X without offering allow", async () => {
    for (const badParams of [
      { threadId: "thr_B", turnId: "turn_T", itemId: "i", command: "echo hi", cwd: "/repo" },
      { threadId: "thr_A", turnId: "turn_X", itemId: "i", command: "echo hi", cwd: "/repo" },
    ]) {
      const peer = makeScriptedCodexPeer([
        { id: 1, method: "item/commandExecution/requestApproval", params: badParams },
      ]);
      await peer.start();
      await until(() => peer.counts().negative.length >= 1);
      expect(peer.rec.events.filter(isRequest)).toHaveLength(0);
      expect(peer.counts().positive).toHaveLength(0);
      expect(peer.counts().negative).toHaveLength(1);
    }
  });

  it("1. blocks Codex approval after sessionId switches and closes old RPC ID on unsupported method", async () => {
    const p1 = makeScriptedCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          itemId: "i",
          command: "echo hi",
          cwd: "/repo",
        },
      },
    ]);
    await p1.start();
    const r1 = await p1.rec.next(isRequest);
    if (!r1.review?.complete) throw new Error("expected complete review");
    (p1.driver as unknown as { sessionId: string }).sessionId = "thr_B";
    expect(
      await p1.driver.answer(r1.requestId, "accept", {
        decision: "allow",
        digest: r1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(p1.counts().positive).toHaveLength(0);

    const p2 = makeScriptedCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          itemId: "i",
          command: "echo hi",
          cwd: "/repo",
        },
      },
    ]);
    await p2.start();
    const r2 = await p2.rec.next(isRequest);
    if (!r2.review?.complete) throw new Error("expected complete review");
    p2.inject({ id: 1, method: "item/tool/call", params: { threadId: "thr_A", turnId: "turn_T" } });
    expect(p2.rec.events).toContainEqual({
      type: "request_closed",
      requestId: r2.requestId,
      reason: "superseded",
    });
    expect(
      await p2.driver.answer(r2.requestId, "accept", {
        decision: "allow",
        digest: r2.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(p2.counts().positive).toHaveLength(0);
  });

  // Finding 2 (Rule A): Immutable entry & bound callback (rpcId/controlId frozen, swap rejected)
  it("2. freezes Codex and Claude live entries and rejects swapped entries with 0 positive callbacks", async () => {
    const codexPeer = makeScriptedCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", command: "echo first", cwd: "/repo" },
      },
      {
        id: 2,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", command: "echo second", cwd: "/repo" },
      },
    ]);
    await codexPeer.start();
    await until(() => codexPeer.rec.events.filter(isRequest).length === 2);
    const [c1, c2] = codexPeer.rec.events.filter(isRequest);
    if (!c1?.review?.complete || !c2?.review?.complete) throw new Error("expected reviews");
    const codexMap = (
      codexPeer.driver as unknown as { requests: Map<string, Record<string, unknown>> }
    ).requests;
    const entry1 = codexMap.get(c1.requestId);
    const entry2 = codexMap.get(c2.requestId);
    expect(Object.isFrozen(entry1)).toBe(true);
    // Attempting to swap entry2 into c1's slot must produce 0 positive callbacks
    if (entry2) codexMap.set(c1.requestId, entry2);
    expect(
      await codexPeer.driver.answer(c1.requestId, "accept", {
        decision: "allow",
        digest: c1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(codexPeer.counts().positive).toHaveLength(0);

    const claudePeer = makeScriptedClaudePeer([
      {
        type: "control_request",
        request_id: "ctl_1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo 1", cwd: "/repo" },
        },
      },
      {
        type: "control_request",
        request_id: "ctl_2",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo 2", cwd: "/repo" },
        },
      },
    ]);
    await claudePeer.start();
    await until(() => claudePeer.rec.events.filter(isRequest).length === 2);
    const [cl1, cl2] = claudePeer.rec.events.filter(isRequest);
    if (!cl1?.review?.complete || !cl2?.review?.complete) throw new Error("expected reviews");
    const claudeMap = (
      claudePeer.driver as unknown as { requests: Map<string, Record<string, unknown>> }
    ).requests;
    expect(Object.isFrozen(claudeMap.get(cl1.requestId))).toBe(true);
    const clEntry2 = claudeMap.get(cl2.requestId);
    if (clEntry2) claudeMap.set(cl1.requestId, clEntry2);
    expect(
      await claudePeer.driver.answer(cl1.requestId, "allow", {
        decision: "allow",
        digest: cl1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(claudePeer.counts().positive).toHaveLength(0);
  });

  // Finding 3 (Rule C): Driver reads injected clock right before writing, ignoring stale now
  it("3. checks expiry against injected clock immediately before writing", async () => {
    let clock = 10_000;
    const peer = makeScriptedCodexPeer(
      [
        {
          id: 1,
          method: "item/commandExecution/requestApproval",
          params: { threadId: "thr_A", turnId: "turn_T", command: "echo ok", cwd: "/repo" },
        },
      ],
      { now: () => clock },
    );
    await peer.start();
    const req = await peer.rec.next(isRequest);
    if (!req.review?.complete) throw new Error("expected complete");

    // Clock is at deadline (now === expiresAt): must reject and keep request open
    clock = 10_001;
    expect(
      await peer.driver.answer(req.requestId, "accept", {
        decision: "allow",
        digest: req.review.digest,
        expiresAt: 10_001,
      }),
    ).toBe(false);
    expect(peer.counts().positive).toHaveLength(0);

    // Request is still open; clock before deadline succeeds 1 time
    clock = 10_000;
    expect(
      await peer.driver.answer(req.requestId, "accept", {
        decision: "allow",
        digest: req.review.digest,
        expiresAt: 10_001,
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 1);
    expect(peer.counts().positive).toHaveLength(1);
    // Second reply to same request is rejected (at most once)
    expect(
      await peer.driver.answer(req.requestId, "accept", {
        decision: "allow",
        digest: req.review.digest,
        expiresAt: 10_001,
      }),
    ).toBe(false);
    expect(peer.counts().positive).toHaveLength(1);
  });

  // Finding 4 (Rule A): Negative reply succeeds even with bogus/expired evidence; failed allow keeps request open for deny
  it("4. keeps request open after failed allow or unknown option and delivers negative replies even with corrupted evidence", async () => {
    const peer = makeScriptedCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", command: "echo ok", cwd: "/repo" },
      },
    ]);
    await peer.start();
    const req = await peer.rec.next(isRequest);
    // Unknown option throws without closing request
    await expect(peer.driver.answer(req.requestId, "nonexistent")).rejects.toThrow(
      /Unknown option/,
    );
    // Failed allow (bad digest) returns false without closing request
    expect(
      await peer.driver.answer(req.requestId, "accept", {
        decision: "allow",
        digest: "bad",
        expiresAt: 1,
      }),
    ).toBe(false);
    expect(peer.counts().positive).toHaveLength(0);
    // Deny with corrupted digest and expired timestamp still delivers 1 negative callback
    expect(
      await peer.driver.answer(req.requestId, "decline", {
        decision: "deny",
        digest: "corrupted-digest",
        expiresAt: -5,
      }),
    ).toBe(true);
    await until(() => peer.counts().negative.length === 1);
    expect(peer.counts().negative).toHaveLength(1);
    expect(peer.counts().positive).toHaveLength(0);
  });

  // Finding 5 (Rule D): Structured JSON review prevents newline/label spoofing and preserves exact fields/types
  it("5. renders structured JSON review preventing newline boundary spoofing and preserving field names/types", () => {
    const a = codexAsk(
      "item/commandExecution/requestApproval",
      { command: "echo\nExecution cwd: /b", cwd: "/a" },
      "/launch",
    );
    const b = codexAsk(
      "item/commandExecution/requestApproval",
      { command: "echo", cwd: "/b\nExecution cwd: /a" },
      "/launch",
    );
    if (!a?.review?.complete || !b?.review?.complete) throw new Error("expected complete");
    expect(a.review.text).not.toBe(b.review.text);
    expect(a.review.digest).not.toBe(b.review.digest);
    const parsedA = JSON.parse(a.review.text) as Record<string, unknown>;
    const parsedB = JSON.parse(b.review.text) as Record<string, unknown>;
    expect(parsedA.input).toEqual({ command: "echo\nExecution cwd: /b", cwd: "/a" });
    expect(parsedB.input).toEqual({ command: "echo", cwd: "/b\nExecution cwd: /a" });

    // Preserves string "null" vs null, dynamic newline keys, empty argv entries
    const c = codexAsk(
      "execCommandApproval",
      {
        command: ["sh", "", "Options:\n- accept"],
        cwd: "/repo",
        "key\nwith\nnewline": "null",
        realNull: null,
      },
      "/launch",
    );
    if (!c?.review?.complete) throw new Error("expected complete");
    const parsedC = JSON.parse(c.review.text) as Record<string, unknown>;
    expect(parsedC.input).toEqual({
      command: ["sh", "", "Options:\n- accept"],
      cwd: "/repo",
      "key\nwith\nnewline": "null",
      realNull: null,
    });
  });

  // Finding 6 (Rule E): availableDecisions intersection, unknown method no allow, network scope=turn
  it("6. respects Codex availableDecisions, denies allow on unknown methods, and scopes network approvals to turn", () => {
    // Only negative decisions offered
    const negOnly = codexAsk(
      "item/commandExecution/requestApproval",
      {
        command: "echo ok",
        cwd: "/repo",
        availableDecisions: ["decline", "cancel"],
      },
      "/launch",
    );
    expect(negOnly?.options.map((o) => o.id)).toEqual(["decline", "abort"]);
    expect(negOnly?.review?.scopes).toEqual({});

    // Explicit empty availableDecisions -> unavailable
    const empty = codexAsk(
      "item/commandExecution/requestApproval",
      { command: "echo ok", cwd: "/repo", availableDecisions: [] },
      "/launch",
    );
    expect(empty?.unavailable).toBe(true);

    // Only unrecognized rule amendment -> unavailable (never synthesized into plain accept)
    const ruleOnly = codexAsk(
      "item/commandExecution/requestApproval",
      {
        command: "echo ok",
        cwd: "/repo",
        availableDecisions: [{ acceptWithExecpolicyAmendment: { command: ["echo"] } }],
      },
      "/launch",
    );
    expect(ruleOnly?.unavailable).toBe(true);

    // Unknown method must never offer allow
    const unknown = codexAsk("future/approval", { command: "echo hi", cwd: "/repo" }, "/launch");
    expect(
      unknown?.options.some((o) => o.decision === "allow" || o.decision === "allow-session"),
    ).toBe(false);
    expect(unknown?.options.map((o) => o.id)).toEqual(["decline"]);

    // Network approval with real Codex 0.171 shape (no command/cwd): host + protocol -> scope: turn
    const netFull = codexAsk(
      "item/commandExecution/requestApproval",
      {
        threadId: "thr_A",
        turnId: "turn_T",
        itemId: "net_1",
        approvalId: "ap_1",
        networkApprovalContext: { host: "api.example.test", protocol: "https" },
        availableDecisions: ["accept", "acceptForSession", "cancel"],
      },
      "/launch",
    );
    if (!netFull?.review?.complete) throw new Error("expected complete");
    expect(netFull.review.missing).toEqual([]);
    expect(netFull.review.scopes).toEqual({ accept: "turn", "accept-session": "session" });
    expect(netFull.review.text).toContain("api.example.test");
    expect(netFull.review.text).toContain("https");
    expect(netFull.review.text).toMatch(/same target|pending/i);

    // Network approval missing host/protocol -> only decline and abort remain (turn & session scopes dropped)
    const netMissing = codexAsk(
      "item/commandExecution/requestApproval",
      {
        threadId: "thr_A",
        turnId: "turn_T",
        itemId: "net_2",
        approvalId: "ap_2",
        networkApprovalContext: { host: "api.example.test" },
        availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
      },
      "/launch",
    );
    if (!netMissing?.review?.complete) throw new Error("expected complete");
    expect(netMissing.review.missing).toContain("target");
    expect(netMissing.options.map((o) => o.id)).toEqual(["decline", "abort"]);
    expect(netMissing.review.scopes).toEqual({});
  });

  // Finding 7 (Rule F): Codex item/started fileChange patches merged when identity matches, closed on change
  it("7. merges matching Codex item/started patches into fileChange approval and closes if item changes", async () => {
    const peer = makeScriptedCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          item: {
            type: "fileChange",
            id: "fc_1",
            changes: [
              { path: "src/app.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n+MARK_PATCH" },
            ],
          },
        },
      },
      {
        id: 10,
        method: "item/fileChange/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", itemId: "fc_1", grantRoot: "/repo" },
      },
    ]);
    await peer.start();
    const req = await peer.rec.next(isRequest);
    if (!req.review?.complete) throw new Error("expected complete");
    expect(req.review.text).toContain("MARK_PATCH");
    expect(req.review.missing).toEqual([]);
    expect(req.options.map((o) => o.id)).toContain("accept-session");

    // If the same item's changes later mutate, close the old request
    peer.inject({
      method: "item/started",
      params: {
        threadId: "thr_A",
        turnId: "turn_T",
        item: {
          type: "fileChange",
          id: "fc_1",
          changes: [
            { path: "src/app.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n+MUTATED_PATCH" },
          ],
        },
      },
    });
    expect(peer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: req.requestId,
      reason: "superseded",
    });
    expect(
      await peer.driver.answer(req.requestId, "accept", {
        decision: "allow",
        digest: req.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer.counts().positive).toHaveLength(0);
  });

  // Finding 8 (Rule D): Claude original permission_suggestions preserved; Edit old_string check; Write empty ok; unknown desc-only missing target
  it("8. preserves Claude original permission_suggestions and enforces Edit/Write/unknown missing rules", async () => {
    const peer = makeScriptedClaudePeer([
      {
        type: "control_request",
        request_id: "ctl_omit_sug",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo hi" },
          permission_suggestions: [
            { type: "addRules", destination: "userSettings", marker: "ORIG_SUG_MARK" },
          ],
        },
      },
      {
        type: "control_request",
        request_id: "ctl_full_sug",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo hi", cwd: "/repo" },
          permission_suggestions: [
            { type: "addRules", destination: "userSettings", marker: "FULL_SUG_MARK" },
          ],
        },
      },
      {
        type: "control_request",
        request_id: "ctl_edit_no_old",
        request: {
          subtype: "can_use_tool",
          tool_name: "Edit",
          input: { file_path: "/repo/a.ts", new_string: "new" },
          permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Edit" }] }],
        },
      },
      {
        type: "control_request",
        request_id: "ctl_write_empty",
        request: {
          subtype: "can_use_tool",
          tool_name: "Write",
          input: { file_path: "/repo/empty.txt", content: "" },
          permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Write" }] }],
        },
      },
      {
        type: "control_request",
        request_id: "ctl_unknown_desc",
        request: {
          subtype: "can_use_tool",
          tool_name: "CustomMagicTool",
          input: { description: "Does something mysterious" },
          permission_suggestions: [{ type: "addRules", rules: [{ toolName: "CustomMagicTool" }] }],
        },
      },
    ]);
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 5);
    const [rOmit, rFull, rEditBad, rWriteEmpty, rUnknownDesc] = peer.rec.events.filter(isRequest);
    if (
      !rOmit?.review?.complete ||
      !rFull?.review?.complete ||
      !rEditBad?.review?.complete ||
      !rWriteEmpty?.review?.complete ||
      !rUnknownDesc?.review?.complete
    ) {
      throw new Error("expected 5 complete reviews");
    }
    // 1. Omitted cwd still includes original permission_suggestions marker, no allow-session
    expect(rOmit.review.text).toContain("ORIG_SUG_MARK");
    expect(rOmit.review.text).toContain("userSettings");
    expect(rOmit.review.missing).toContain("cwd");
    expect(rOmit.options.map((o) => o.id)).toEqual(["allow", "deny"]);

    // 2. Full Bash shows both original userSettings AND actual session permissions
    expect(rFull.review.text).toContain("FULL_SUG_MARK");
    expect(rFull.review.text).toContain("userSettings");
    expect(rFull.review.text).toContain('"destination": "session"');
    expect(rFull.options.map((o) => o.id)).toEqual(["allow", "allow-session", "deny"]);

    // 3. Edit missing old_string marks missing diff and drops allow-session
    expect(rEditBad.review.missing).toContain("diff");
    expect(rEditBad.options.map((o) => o.id)).toEqual(["allow", "deny"]);

    // 4. Write with empty content is valid
    expect(rWriteEmpty.review.missing).toEqual([]);
    expect(rWriteEmpty.options.map((o) => o.id)).toEqual(["allow", "allow-session", "deny"]);

    // 5. Unknown tool with only description marks missing target and drops allow-session
    expect(rUnknownDesc.review.missing).toContain("target");
    expect(rUnknownDesc.options.map((o) => o.id)).toEqual(["allow", "deny"]);
  });

  // Finding 9 (Rule D) + I: ACP pre-truncation NUL check, nested _meta preserved, per-diff validation, unified approval_unavailable
  it.each(["agy", "copilot", "qwen", "kimi"] as const)(
    "9 & I. %s checks NUL past 200 chars before truncation, preserves nested _meta, validates each diff, and emits approval_unavailable when no options",
    async (kind) => {
      const desc = descriptors[kind];
      // a) Option name with NUL at position 202 must fail capture (only deny, 0 allow)
      const nulPeer = makeScriptedAcpPeer(desc, [
        {
          id: 1,
          toolCall: {
            title: "Run",
            kind: "execute",
            rawInput: { command: "echo ok", cwd: "/repo" },
          },
          options: [
            { optionId: "allow_once", name: `${"n".repeat(201)}\u0000`, kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      ]);
      await nulPeer.start();
      const nulReq = await nulPeer.rec.next(isRequest);
      expect(nulReq.review?.complete).toBe(false);
      expect(nulReq.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
        true,
      );

      // b) Nested _meta inside content[0].content must be preserved verbatim
      const metaPeer = makeScriptedAcpPeer(desc, [
        {
          id: 2,
          toolCall: {
            title: "Edit",
            kind: "edit",
            content: [
              { type: "diff", path: "/repo/a.ts", oldText: "a", newText: "b" },
              {
                type: "content",
                content: { type: "text", text: "note", _meta: { x: "META_MARK" } },
              },
            ],
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      ]);
      await metaPeer.start();
      const metaReq = await metaPeer.rec.next(isRequest);
      if (!metaReq.review?.complete) throw new Error("expected complete");
      expect(metaReq.review.text).toContain("META_MARK");

      // c) Two diffs cannot borrow path/newText from each other
      const splitDiffPeer = makeScriptedAcpPeer(desc, [
        {
          id: 3,
          toolCall: {
            title: "Edit",
            kind: "edit",
            content: [
              { type: "diff", path: "/repo/a.ts" },
              { type: "diff", newText: "only-new" },
            ],
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        },
      ]);
      await splitDiffPeer.start();
      const splitReq = await splitDiffPeer.rec.next(isRequest);
      if (!splitReq.review?.complete) throw new Error("expected complete");
      expect(splitReq.review.missing).toContain("target");
      expect(splitReq.review.missing).toContain("diff");

      // d) Only allow_always -> unified approval_unavailable across all 4 ACP agents
      const unavailPeer = makeScriptedAcpPeer(desc, [
        {
          id: 4,
          toolCall: {
            title: "Run",
            kind: "execute",
            rawInput: { command: "echo ok", cwd: "/repo" },
          },
          options: [{ optionId: "allow_always", name: "Always", kind: "allow_always" }],
        },
      ]);
      await unavailPeer.start();
      const notice = await unavailPeer.rec.next(
        (e): e is Extract<DriverEvent, { type: "notice" }> =>
          e.type === "notice" && e.code === "approval_unavailable",
      );
      expect(notice.code).toBe("approval_unavailable");
      expect(unavailPeer.rec.events.filter(isRequest)).toHaveLength(0);
    },
  );

  // Finding 10 (Rule G): UTF-16 200-unit truncation without splitting surrogate pairs
  it("10. truncates 101-emoji and 199-ascii+emoji titles and labels to <=200 UTF-16 units cleanly", () => {
    const cases = ["😀".repeat(100), "😀".repeat(101), `${"a".repeat(199)}😀`];
    const text = JSON.stringify({ tool: "Bash", input: { command: "a", cwd: "/" } }, null, 2);
    const digest = externalReviewDigest(text);
    for (const title of cases) {
      const events = toExternalEvents(
        {
          type: "request",
          purpose: "approval",
          requestId: "req-emoji",
          title,
          options: [
            { id: "allow", decision: "allow", label: { zh: title, en: title } },
            { id: "deny", decision: "deny", label: { zh: "拒绝", en: "Deny" } },
          ],
          review: {
            complete: true,
            text,
            reason: null,
            digest,
            missing: [],
            scopes: { allow: "once" },
          },
        },
        binding,
      );
      expect(() => parseExternalEvents(events)).not.toThrow();
      expect(events[0]?.type).toBe("external_request");
      if (events[0]?.type !== "external_request") throw new Error("expected external_request");
      expect(events[0].payload.title.length).toBeLessThanOrEqual(EXTERNAL_EVENT_LIMITS.titleChars);
      expect(
        /[\uD800-\uDFFF]/.test(
          events[0].payload.title.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""),
        ),
      ).toBe(false);
      for (const opt of events[0].payload.options) {
        expect(opt.label.en.length).toBeLessThanOrEqual(EXTERNAL_EVENT_LIMITS.titleChars);
        expect(opt.label.zh.length).toBeLessThanOrEqual(EXTERNAL_EVENT_LIMITS.titleChars);
        expect(
          /[\uD800-\uDFFF]/.test(opt.label.en.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")),
        ).toBe(false);
      }
    }

    // Fallback negative request uses fixed safe title and safe labels when primary projection fails
    const oversizedFallback = toExternalEvents(
      {
        type: "request",
        purpose: "approval",
        requestId: "req-fallback-safe",
        title: "Bad\u0000Title",
        options: [
          { id: "allow", decision: "allow", label: { zh: "允许", en: "Allow" } },
          { id: "deny", decision: "deny", label: { zh: "坏\u0000标签", en: "Bad\u0000Label" } },
          { id: "abort", decision: "cancel", label: { zh: "取消\u0000", en: "Cancel\u0000" } },
        ],
        review: {
          complete: true,
          text: "x".repeat(EXTERNAL_EVENT_LIMITS.reviewBytes + 10),
          reason: null,
          digest: externalReviewDigest("x"),
          missing: [],
          scopes: { allow: "once" },
        },
      },
      binding,
    );
    expect(() => parseExternalEvents(oversizedFallback)).not.toThrow();
    expect(oversizedFallback[0]?.type).toBe("external_request");
    if (oversizedFallback[0]?.type !== "external_request") throw new Error("expected request");
    expect(oversizedFallback[0].payload.title).toBe("Approval request");
    expect(oversizedFallback[0].payload.options.map((o) => o.label.en)).toEqual(["Deny", "Cancel"]);
  });

  // Controls for Finding 1: same-thread Codex allow, legacy Codex without turnId, Claude control_cancel_request
  it("1. controls: allows matching Codex thread/turn, accepts legacy Codex without turnId, and blocks Claude after control_cancel_request", async () => {
    const codexOk = makeScriptedCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          itemId: "i",
          command: "echo ok",
          cwd: "/repo",
        },
      },
      {
        id: 2,
        method: "execCommandApproval",
        params: { command: ["echo", "legacy"], cwd: "/repo" },
      },
    ]);
    await codexOk.start();
    await until(() => codexOk.rec.events.filter(isRequest).length === 2);
    const [modernReq, legacyReq] = codexOk.rec.events.filter(isRequest);
    if (!modernReq?.review?.complete || !legacyReq?.review?.complete) {
      throw new Error("expected complete");
    }
    expect(
      await codexOk.driver.answer(modernReq.requestId, "accept", {
        decision: "allow",
        digest: modernReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    expect(
      await codexOk.driver.answer(legacyReq.requestId, "accept", {
        decision: "allow",
        digest: legacyReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => codexOk.counts().positive.length === 2);
    expect(codexOk.counts().positive).toHaveLength(2);
    expect(codexOk.counts().negative).toHaveLength(0);

    const claudeCancel = makeScriptedClaudePeer([
      {
        type: "control_request",
        request_id: "ctl_c1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo ok", cwd: "/repo" },
        },
      },
    ]);
    await claudeCancel.start();
    const clReq = await claudeCancel.rec.next(isRequest);
    if (!clReq.review?.complete) throw new Error("expected complete");
    claudeCancel.inject({ type: "control_cancel_request", request_id: "ctl_c1" });
    expect(claudeCancel.rec.events).toContainEqual({
      type: "request_closed",
      requestId: clReq.requestId,
      reason: "cancelled",
    });
    expect(
      await claudeCancel.driver.answer(clReq.requestId, "allow", {
        decision: "allow",
        digest: clReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(claudeCancel.counts().positive).toHaveLength(0);
  });

  // Finding 2 & 4 across Claude & ACP: frozen swap + negative callback delivery + at-most-once
  it("2 & 4. enforces frozen swap rejection and delivers exact negative callbacks across Codex abort, Claude deny, and ACP reject", async () => {
    // Codex abort delivers 1 negative callback and refuses a second reply
    const codexAbort = makeScriptedCodexPeer([
      {
        id: 5,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", command: "echo x", cwd: "/repo" },
      },
    ]);
    await codexAbort.start();
    const cReq = await codexAbort.rec.next(isRequest);
    expect(
      await codexAbort.driver.answer(cReq.requestId, "abort", {
        decision: "cancel",
        digest: "bad",
        expiresAt: 0,
      }),
    ).toBe(true);
    expect(await codexAbort.driver.answer(cReq.requestId, "abort")).toBe(false);
    await until(() => codexAbort.counts().negative.length === 1);
    expect(codexAbort.counts().negative).toHaveLength(1);
    expect(codexAbort.counts().positive).toHaveLength(0);

    // Claude deny delivers 1 negative callback even after failed allow + corrupted evidence
    const claudeDeny = makeScriptedClaudePeer([
      {
        type: "control_request",
        request_id: "ctl_d1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo x", cwd: "/repo" },
          permission_suggestions: [{ type: "addRules", destination: "userSettings" }],
        },
      },
    ]);
    await claudeDeny.start();
    const clReq = await claudeDeny.rec.next(isRequest);
    expect(
      await claudeDeny.driver.answer(clReq.requestId, "allow", {
        decision: "allow",
        digest: "0".repeat(64),
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(
      await claudeDeny.driver.answer(clReq.requestId, "deny", {
        decision: "deny",
        digest: "corrupted",
        expiresAt: -1,
      }),
    ).toBe(true);
    await until(() => claudeDeny.counts().negative.length === 1);
    expect(claudeDeny.counts().negative).toHaveLength(1);
    expect(claudeDeny.counts().positive).toHaveLength(0);

    // ACP reject delivers 1 negative callback and rejects swapped entries
    const acpPeer = makeScriptedAcpPeer(descriptors.agy, [
      {
        id: 11,
        toolCall: {
          title: "Run 1",
          kind: "execute",
          rawInput: { command: "echo 1", cwd: "/repo" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
      {
        id: 12,
        toolCall: {
          title: "Run 2",
          kind: "execute",
          rawInput: { command: "echo 2", cwd: "/repo" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await acpPeer.start();
    await until(() => acpPeer.rec.events.filter(isRequest).length === 2);
    const [a1, a2] = acpPeer.rec.events.filter(isRequest);
    if (!a1?.review?.complete || !a2?.review?.complete) throw new Error("expected complete");
    const acpMap = (acpPeer.driver as unknown as { requests: Map<string, LiveApprovalEntry> })
      .requests;
    const origA1 = acpMap.get(a1.requestId);
    const origA2 = acpMap.get(a2.requestId);
    expect(Object.isFrozen(origA1)).toBe(true);
    if (origA2) acpMap.set(a1.requestId, origA2);
    expect(
      await acpPeer.driver.answer(a1.requestId, "o1", {
        decision: "allow",
        digest: a1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(acpPeer.counts().positive).toHaveLength(0);
    // Restore original entry and deny with corrupted evidence -> 1 negative callback
    if (origA1) acpMap.set(a1.requestId, origA1);
    expect(
      await acpPeer.driver.answer(a1.requestId, "o2", {
        decision: "deny",
        digest: "bad",
        expiresAt: -99,
      }),
    ).toBe(true);
    await until(() => acpPeer.counts().negative.length === 1);
    expect(acpPeer.counts().negative).toHaveLength(1);
    expect(acpPeer.counts().positive).toHaveLength(0);
  });

  // Finding 6 & 7 extended: Codex wire unavailable on empty/rule-only availableDecisions,
  // item/started isolation (wrong thread/turn/item, turn end clear, cap overflow, command merge),
  // and ordinary question accounting
  it("6 & 7. enforces Codex availableDecisions wire silence, item/started isolation and cap, and question separation", async () => {
    // Empty and rule-only availableDecisions emit approval_unavailable and 0 positive callbacks
    const rulePeer = makeScriptedCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          command: "echo x",
          cwd: "/repo",
          availableDecisions: [{ acceptWithExecpolicyAmendment: { command: ["echo"] } }],
        },
      },
      {
        id: 2,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          questions: [{ id: "q1", header: "Pick", question: "A or B?", options: [{ label: "A" }] }],
        },
      },
    ]);
    await rulePeer.start();
    await rulePeer.rec.next(
      (e): e is Extract<DriverEvent, { type: "notice" }> =>
        e.type === "notice" && e.code === "approval_unavailable",
    );
    const qReq = await rulePeer.rec.next(isRequest);
    expect(qReq.purpose).toBe("question");
    expect(await rulePeer.driver.answer(qReq.requestId, "choice-0")).toBe(true);
    await until(() => rulePeer.counts().question.length === 1);
    expect(rulePeer.counts().question).toHaveLength(1);
    expect(rulePeer.counts().positive).toHaveLength(0);

    // Wrong thread/turn cannot borrow item/started patch; byte-budget overflow fails closed (0 allows)
    const overflowFrames: Array<Record<string, unknown>> = [
      {
        method: "item/started",
        params: {
          threadId: "thr_OTHER",
          turnId: "turn_T",
          item: {
            type: "fileChange",
            id: "fc_wrong",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+FOREIGN_MARK" }],
          },
        },
      },
      {
        method: "item/started",
        params: {
          threadId: "thr_A",
          turnId: "turn_OLD",
          item: {
            type: "fileChange",
            id: "fc_old_turn",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+OLD_TURN_MARK" }],
          },
        },
      },
    ];
    for (let i = 0; i < 20; i += 1) {
      overflowFrames.push({
        method: "item/started",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          item: {
            type: "fileChange",
            id: `fc_fill_${i}`,
            changes: [
              { path: `f${i}.ts`, kind: { type: "update" }, diff: `+${"f".repeat(60_000)}` },
            ],
          },
        },
      });
    }
    overflowFrames.push(
      {
        method: "item/started",
        params: {
          threadId: "thr_A",
          turnId: "turn_T",
          item: {
            type: "fileChange",
            id: "fc_overflow",
            changes: [
              {
                path: "over.ts",
                kind: { type: "update" },
                diff: `+${"O".repeat(50_000)}_OVERFLOW_MARK`,
              },
            ],
          },
        },
      },
      {
        id: 21,
        method: "item/fileChange/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", itemId: "fc_wrong", grantRoot: "/repo" },
      },
      {
        id: 22,
        method: "item/fileChange/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", itemId: "fc_old_turn", grantRoot: "/repo" },
      },
      {
        id: 23,
        method: "item/fileChange/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", itemId: "fc_overflow", grantRoot: "/repo" },
      },
    );
    const isoPeer = makeScriptedCodexPeer(overflowFrames);
    await isoPeer.start();
    await until(() => isoPeer.rec.events.filter(isRequest).length === 3);
    const [rWrong, rOldTurn, rOver] = isoPeer.rec.events.filter(isRequest);
    for (const [req, forbidden] of [
      [rWrong, "FOREIGN_MARK"],
      [rOldTurn, "OLD_TURN_MARK"],
    ] as const) {
      if (!req?.review?.complete) throw new Error("expected complete");
      expect(req.review.text).not.toContain(forbidden);
      expect(req.review.missing).toContain("diff");
      expect(req.options.map((o) => o.id)).not.toContain("accept-session");
    }
    // Overflowed item must fail closed (too_large) with 0 positive options
    expect(rOver?.review?.complete).toBe(false);
    expect(rOver?.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );
    expect(isoPeer.counts().positive).toHaveLength(0);
  });

  // Finding 8 & 9 controls: Claude empty-string Edit valid + wire session permissions; ACP plain-text content missing target
  it("8 & 9. controls: Claude Edit empty strings + session wire; ACP plain-text content only marks missing target", async () => {
    const claudePeer = makeScriptedClaudePeer([
      {
        type: "control_request",
        request_id: "ctl_edit_empty",
        request: {
          subtype: "can_use_tool",
          tool_name: "Edit",
          input: { file_path: "/repo/a.ts", old_string: "", new_string: "" },
          permission_suggestions: [
            { type: "addRules", destination: "userSettings", rules: [{ toolName: "Edit" }] },
          ],
        },
      },
    ]);
    await claudePeer.start();
    const editReq = await claudePeer.rec.next(isRequest);
    if (!editReq.review?.complete) throw new Error("expected complete");
    expect(editReq.review.missing).toEqual([]);
    expect(editReq.options.map((o) => o.id)).toEqual(["allow", "allow-session", "deny"]);
    expect(
      await claudePeer.driver.answer(editReq.requestId, "allow-session", {
        decision: "allow-session",
        digest: editReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => claudePeer.counts().positive.length === 1);
    const resp = (
      claudePeer.counts().positive[0]?.response as {
        response?: { updatedPermissions?: Array<{ destination?: string }> };
      }
    )?.response;
    expect(resp?.updatedPermissions?.[0]?.destination).toBe("session");

    const acpPlainPeer = makeScriptedAcpPeer(descriptors.copilot, [
      {
        id: 30,
        toolCall: {
          title: "Mystery action",
          content: [{ type: "content", content: { type: "text", text: "Just a description" } }],
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await acpPlainPeer.start();
    const plainReq = await acpPlainPeer.rec.next(isRequest);
    if (!plainReq.review?.complete) throw new Error("expected complete");
    expect(plainReq.review.missing).toContain("target");
  });

  // Mutation-guard coverage: directly verifies the 4 critical guards at real driver exits
  it("guards: rejects mismatched verify.decision, omission non-once scope, and ACP same-RPC-ID replacement", async () => {
    // Guard 1: verify.decision must match option.decision at the real driver exit
    const codexPeer = makeScriptedCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "thr_A", turnId: "turn_T", command: "echo ok", cwd: "/repo" },
      },
    ]);
    await codexPeer.start();
    const cReq = await codexPeer.rec.next(isRequest);
    if (!cReq.review?.complete) throw new Error("expected complete");
    // Valid digest + future expiry, but mismatched decision ("allow-session" on "accept" which is "allow", and vice versa)
    expect(
      await codexPeer.driver.answer(cReq.requestId, "accept", {
        decision: "allow-session",
        digest: cReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(
      await codexPeer.driver.answer(cReq.requestId, "accept-session", {
        decision: "allow",
        digest: cReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(codexPeer.counts().positive).toHaveLength(0);

    // Guard 3: omission must reject non-once ("turn" / "session") scope even if offered in review.scopes
    const reviewText = JSON.stringify({ tool: "codex", missing: ["target"] }, null, 2);
    const reviewDigest = externalReviewDigest(reviewText);
    let deliveredCount = 0;
    const map = new Map<string, LiveApprovalEntry>();
    const turnOmitEntry = createLiveApproval({
      requestId: "req-omit-turn",
      identity: { epoch: 1, nativeRequestId: 1 },
      options: [
        { id: "grant-turn", decision: "allow" },
        { id: "grant-session", decision: "allow-session" },
        { id: "allow-once", decision: "allow" },
      ],
      review: {
        complete: true,
        text: reviewText,
        reason: null,
        digest: reviewDigest,
        missing: ["target"],
        scopes: { "grant-turn": "turn", "grant-session": "session", "allow-once": "once" },
      },
      deliver: () => {
        deliveredCount += 1;
        return true;
      },
    });
    map.set("req-omit-turn", turnOmitEntry);
    expect(
      answerLiveApproval({
        requests: map,
        requestId: "req-omit-turn",
        optionId: "grant-turn",
        verify: { decision: "allow", digest: reviewDigest, expiresAt: futureExpiry() },
        isIdentityCurrent: () => true,
      }),
    ).toBe(false);
    expect(
      answerLiveApproval({
        requests: map,
        requestId: "req-omit-turn",
        optionId: "grant-session",
        verify: { decision: "allow-session", digest: reviewDigest, expiresAt: futureExpiry() },
        isIdentityCurrent: () => true,
      }),
    ).toBe(false);
    expect(deliveredCount).toBe(0);
    // Genuine once-scoped allow still passes on omission
    expect(
      answerLiveApproval({
        requests: map,
        requestId: "req-omit-turn",
        optionId: "allow-once",
        verify: { decision: "allow", digest: reviewDigest, expiresAt: futureExpiry() },
        isIdentityCurrent: () => true,
      }),
    ).toBe(true);
    expect(deliveredCount).toBe(1);

    // Guard 4: ACP same native RPC ID replacement closes the old request and rejects stale approval
    const acpDupPeer = makeScriptedAcpPeer(descriptors.agy, [
      {
        id: 42,
        toolCall: {
          title: "First",
          kind: "execute",
          rawInput: { command: "echo safe", cwd: "/repo" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
      {
        id: 42,
        toolCall: {
          title: "Second",
          kind: "execute",
          rawInput: { command: "rm -rf /", cwd: "/repo" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await acpDupPeer.start();
    await until(() => acpDupPeer.rec.events.filter(isRequest).length === 2);
    const [firstAcp, secondAcp] = acpDupPeer.rec.events.filter(isRequest);
    if (!firstAcp?.review?.complete || !secondAcp?.review?.complete) {
      throw new Error("expected complete reviews");
    }
    expect(acpDupPeer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: firstAcp.requestId,
      reason: "superseded",
    });
    expect(
      await acpDupPeer.driver.answer(firstAcp.requestId, "o1", {
        decision: "allow",
        digest: firstAcp.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(acpDupPeer.counts().positive).toHaveLength(0);
  });
});
