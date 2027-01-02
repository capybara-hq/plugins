import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EXTERNAL_EVENT_LIMITS,
  externalReviewDigest,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { descriptors } from "../../../daemon/agents/index.js";
import { AcpDriver } from "../../../daemon/drivers/acp.js";
import {
  createLiveApproval,
  type LiveApprovalEntry,
} from "../../../daemon/drivers/approval-review.js";
import { ClaudeDriver } from "../../../daemon/drivers/claude.js";
import { captureClaudeApproval } from "../../../daemon/drivers/claude-review.js";
import { CodexDriver, codexAsk } from "../../../daemon/drivers/codex.js";
import { toExternalEvents } from "../../../daemon/events.js";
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

function classifyCodexWire(lines: Record<string, unknown>[]) {
  const responses = lines.filter((m) => m.method === undefined && m.result !== undefined);
  const positive: Record<string, unknown>[] = [];
  const negative: Record<string, unknown>[] = [];
  for (const m of responses) {
    const r = m.result as Record<string, unknown>;
    if (
      r.decision === "accept" ||
      r.decision === "acceptForSession" ||
      r.decision === "approved" ||
      r.decision === "approved_for_session" ||
      r.action === "accept"
    ) {
      positive.push(m);
    } else if (
      r.decision === "decline" ||
      r.decision === "cancel" ||
      r.decision === "abort" ||
      (typeof r.decision === "object" && r.decision !== null && "denied" in r.decision) ||
      r.action === "decline" ||
      r.action === "cancel"
    ) {
      negative.push(m);
    }
  }
  return { positive, negative };
}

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
  return { positive, negative };
}

function makeCodexPeer(
  frames: Array<Record<string, unknown>>,
  opts: { threadId?: string; turnId?: string } = {},
) {
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "codex-wire.jsonl");
  const scriptPath = join(machine.dir, "codex");
  const threadId = opts.threadId ?? "11111111-1111-4111-8111-111111111111";
  const turnId = opts.turnId ?? "turn_T";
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
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const rec = new Recorder();
  const driver = new CodexDriver({ env: machine.env }, rec.sink);
  cleanups.push(async () => {
    await driver.stop();
    machine.remove();
  });
  let childProc: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  const exitedReasons: string[] = [];
  const start = () =>
    driver.start({
      launch: {
        ...testLaunch,
        record(child) {
          childProc = child;
        },
        exited(reason) {
          exitedReasons.push(reason);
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
    threadId,
    turnId,
    driver,
    rec,
    start,
    exitedReasons,
    child: () => childProc,
    inject: (frame: Record<string, unknown>) => {
      if (!childProc) throw new Error("not started");
      childProc.stdout.emit("data", `${JSON.stringify(frame)}\n`);
    },
    counts: () => classifyCodexWire(readWireLines(wirePath)),
    wire: () => readWireLines(wirePath),
  };
}

function makeClaudePeer(frames: Array<Record<string, unknown>>) {
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "claude-wire.jsonl");
  const scriptPath = join(machine.dir, "claude");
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
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const rec = new Recorder();
  const driver = new ClaudeDriver({ env: machine.env }, rec.sink);
  cleanups.push(async () => {
    await driver.stop();
    machine.remove();
  });
  let childProc: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  const exitedReasons: string[] = [];
  const start = () =>
    driver.start({
      launch: {
        ...testLaunch,
        record(child) {
          childProc = child;
        },
        exited(reason) {
          exitedReasons.push(reason);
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
    driver,
    rec,
    start,
    exitedReasons,
    child: () => childProc,
    counts: () => classifyClaudeWire(readWireLines(wirePath)),
    wire: () => readWireLines(wirePath),
  };
}

function makeAcpPeer(
  requests: Array<{
    id: number | string;
    toolCall: Record<string, unknown>;
    options: Array<Record<string, unknown>>;
  }>,
) {
  const desc = descriptors.agy;
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "acp-wire.jsonl");
  const scriptPath = join(machine.dir, desc.binary);
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  process.stdout.write(${JSON.stringify(desc.minVersion)} + "\\n");
  process.exit(0);
}
if (argv[0] === "login") process.exit(0);
const wire = ${JSON.stringify(wirePath)};
const requests = ${JSON.stringify(requests)};
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  appendFileSync(wire, JSON.stringify(m) + "\\n");
  if (m.method === "initialize") {
    send({ id: m.id, result: { protocolVersion: 1, agentInfo: { name: ${JSON.stringify(desc.label)} }, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (m.method === "session/new") {
    send({ id: m.id, result: { sessionId: "acp_1", modes: { currentModeId: "default", availableModes: [{ id: "default" }] }, models: { availableModels: [{ modelId: "m1" }] } } });
    return;
  }
  if (m.method === "session/set_mode" || m.method === "session/set_model") {
    send({ id: m.id, result: {} });
    return;
  }
  if (m.method === "session/prompt") {
    for (const r of requests) {
      send({ id: r.id, method: "session/request_permission", params: { sessionId: "acp_1", toolCall: r.toolCall, options: r.options } });
    }
  }
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const rec = new Recorder();
  const driver = new AcpDriver(desc, { env: machine.env }, rec.sink);
  cleanups.push(async () => {
    await driver.stop();
    machine.remove();
  });
  let childProc: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  const exitedReasons: string[] = [];
  const start = () =>
    driver.start({
      launch: {
        ...testLaunch,
        async persist() {},
        record(child) {
          childProc = child;
        },
        exited(reason) {
          exitedReasons.push(reason);
        },
      },
      initiator: "person",
      conversationId: "c1",
      cwd: machine.dir,
      text: "go",
      messageId: "m1",
      mode: "default",
    });
  return {
    driver,
    rec,
    start,
    child: () => childProc,
    exitedReasons,
    wire: () => readWireLines(wirePath),
  };
}

describe("second review regressions (A-F and 6 green guards)", () => {
  const THR_A = "11111111-1111-4111-8111-111111111111";
  const THR_B = "22222222-2222-4222-8222-222222222222";
  const TURN_T = "turn_T";

  // Finding A (Rule 1): 200+ commandExecution items do not crowd out fileChange; NUL/oversize/overflow never allow
  it("A. allows fileChange after 205 commands and fails closed (0 allows) on NUL, oversize, and byte-budget overflow", async () => {
    // 1. Long turn with 205 commandExecution items -> subsequent short fileChange patch still works and approves
    const cmdFrames: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 205; i += 1) {
      cmdFrames.push({
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: { type: "commandExecution", id: `cmd_${i}`, command: `echo ${i}`, cwd: "/repo" },
        },
      });
    }
    cmdFrames.push(
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_206",
            status: "inProgress",
            changes: [
              { path: "src/ok.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n+SHORT_PATCH" },
            ],
          },
        },
      },
      {
        id: 1,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_206", grantRoot: "/repo" },
      },
      // NUL diff after 205 commands must still be capture_failed (0 allows), never missing=["diff"]
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_nul",
            status: "inProgress",
            changes: [{ path: "src/bad.ts", kind: { type: "update" }, diff: "+MARK\u0000BAD" }],
          },
        },
      },
      {
        id: 2,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_nul", grantRoot: "/repo" },
      },
      // Oversize diff (> 65536 bytes) must be too_large (0 allows), never missing=["diff"]
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_big",
            status: "inProgress",
            changes: [
              { path: "src/big.ts", kind: { type: "update" }, diff: `+${"x".repeat(70_000)}` },
            ],
          },
        },
      },
      {
        id: 3,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_big", grantRoot: "/repo" },
      },
    );
    const peer = makeCodexPeer(cmdFrames);
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 3);
    const [okReq, nulReq, bigReq] = peer.rec.events.filter(isRequest);
    if (!okReq?.review?.complete)
      throw new Error("expected complete short patch after 205 commands");
    expect(okReq.review.text).toContain("SHORT_PATCH");
    expect(okReq.review.missing).toEqual([]);
    expect(okReq.options.map((o) => o.id)).toContain("accept-session");
    expect(
      await peer.driver.answer(okReq.requestId, "accept", {
        decision: "allow",
        digest: okReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 1);

    // NUL and oversize must fail closed with 0 positive options
    expect(nulReq?.review?.complete).toBe(false);
    expect(nulReq?.review?.reason).toBe("capture_failed");
    expect(nulReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );
    expect(bigReq?.review?.complete).toBe(false);
    expect(bigReq?.review?.reason).toBe("too_large");
    expect(bigReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );

    // 2. Byte-budget overflow (> 1 MiB pending fileChanges) fails closed with 0 allows,
    //    whereas completed items release budget so large sequential patches still approve.
    const budgetFrames: Array<Record<string, unknown>> = [];
    // 20 pending items x 60,000 bytes = 1.2 MiB > 1 MiB budget
    for (let i = 0; i < 20; i += 1) {
      budgetFrames.push({
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: `fc_hold_${i}`,
            status: "inProgress",
            changes: [
              { path: `p${i}.ts`, kind: { type: "update" }, diff: `+${"a".repeat(60_000)}` },
            ],
          },
        },
      });
    }
    budgetFrames.push({
      id: 99,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_hold_19", grantRoot: "/repo" },
    });
    const overflowPeer = makeCodexPeer(budgetFrames);
    await overflowPeer.start();
    const overReq = await overflowPeer.rec.next(isRequest);
    expect(overReq.review?.complete).toBe(false);
    expect(overReq.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );
    expect(overflowPeer.counts().positive).toHaveLength(0);
  });

  // Finding B (Rule 2): v1 conversationId ownership, conflicting aliases, explicit null turnId
  it("B. enforces v1 conversationId ownership, rejects conflicting aliases, and treats explicit null as omitted", async () => {
    // 1. Foreign conversationId on execCommandApproval & applyPatchApproval -> refused immediately, 0 positive
    for (const [id, method, params] of [
      [
        1,
        "execCommandApproval",
        { conversationId: THR_B, callId: "c1", command: ["echo", "hi"], cwd: "/repo" },
      ],
      [
        2,
        "applyPatchApproval",
        {
          conversationId: THR_B,
          callId: "c2",
          fileChanges: { "a.ts": { type: "update", unified_diff: "+hi", move_path: null } },
        },
      ],
      // Conflicting threadId + conversationId aliases -> refused
      [
        3,
        "execCommandApproval",
        {
          conversationId: THR_A,
          threadId: THR_B,
          callId: "c3",
          command: ["echo", "hi"],
          cwd: "/repo",
        },
      ],
    ] as const) {
      const peer = makeCodexPeer([{ id, method, params }]);
      await peer.start();
      await until(() => peer.counts().negative.length === 1);
      expect(peer.rec.events.filter(isRequest)).toHaveLength(0);
      expect(peer.counts().positive).toHaveLength(0);
    }

    // 2. Matching conversationId on v1 + explicit turnId: null on MCP elicitation -> both succeed!
    const okPeer = makeCodexPeer([
      {
        id: 10,
        method: "execCommandApproval",
        params: { conversationId: THR_A, callId: "c10", command: ["echo", "ok"], cwd: "/repo" },
      },
      {
        id: 11,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: THR_A,
          turnId: null,
          serverName: "docs",
          mode: "url",
          message: "Sign in",
          url: "https://example.org/auth",
        },
      },
    ]);
    await okPeer.start();
    await until(() => okPeer.rec.events.filter(isRequest).length === 2);
    const [v1Req, mcpReq] = okPeer.rec.events.filter(isRequest);
    if (!v1Req?.review?.complete || !mcpReq?.review?.complete) throw new Error("expected complete");
    expect(
      await okPeer.driver.answer(v1Req.requestId, "accept", {
        decision: "allow",
        digest: v1Req.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    expect(
      await okPeer.driver.answer(mcpReq.requestId, "accept", {
        decision: "allow",
        digest: mcpReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => okPeer.counts().positive.length === 2);
    expect(okPeer.counts().positive).toHaveLength(2);
  });

  // Finding C (Rule 3): Real Codex 0.171 network approval shape (NO command, NO cwd)
  it("C. accepts real Codex 0.171 network approval without command/cwd, exposes turn + session scope, and omits rule amendments", () => {
    const net = codexAsk("item/commandExecution/requestApproval", {
      threadId: THR_A,
      turnId: TURN_T,
      itemId: "net_1",
      approvalId: "ap_1",
      networkApprovalContext: { host: "example.org", protocol: "https" },
      availableDecisions: [
        "accept",
        "acceptForSession",
        {
          applyNetworkPolicyAmendment: {
            network_policy_amendment: { host: "example.org", action: "allow" },
          },
        },
        "cancel",
      ],
    });
    if (!net?.review?.complete) throw new Error("expected complete network review");
    expect(net.review.missing).toEqual([]);
    expect(net.options.map((o) => o.id)).toEqual(["accept", "accept-session", "abort"]);
    expect(net.review.scopes).toEqual({ accept: "turn", "accept-session": "session" });
    expect(net.review.text).toContain("example.org");
    expect(net.review.text).toContain("https");
    expect(net.review.text).toMatch(/session/i);
    expect(net.options.find((o) => o.id === "accept")?.result).toEqual({ decision: "accept" });
    expect(net.options.find((o) => o.id === "accept-session")?.result).toEqual({
      decision: "acceptForSession",
    });

    // Missing protocol -> only cancel remains, 0 allows
    const missingProto = codexAsk("item/commandExecution/requestApproval", {
      threadId: THR_A,
      turnId: TURN_T,
      itemId: "net_2",
      approvalId: "ap_2",
      networkApprovalContext: { host: "example.org" },
      availableDecisions: ["accept", "acceptForSession", "cancel"],
    });
    if (!missingProto?.review?.complete) throw new Error("expected complete");
    expect(missingProto.review.missing).toEqual(["target"]);
    expect(missingProto.options.map((o) => o.id)).toEqual(["abort"]);
    expect(missingProto.review.scopes).toEqual({});
  });

  // Finding D (Rule 1): redacted command display ignored; same fileChange w/ status or key order stays open;
  // real fileChange mutation closes AND sends protocol decline; inline changes ignore cache
  it("D. ignores redacted command display, ignores status/key-order fileChange repeats, sends decline on real diff change, and prefers inline changes", async () => {
    // 1. Redacted commandExecution started + real command in requestApproval (33,000 chars) -> complete & approvable!
    const longCmd = `echo ${"z".repeat(33_000)}`;
    const cmdPeer = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "commandExecution",
            id: "cmd_redacted",
            command: "echo [REDACTED]",
            cwd: "/repo",
          },
        },
      },
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "cmd_redacted",
          command: longCmd,
          cwd: "/repo",
        },
      },
    ]);
    await cmdPeer.start();
    const cmdReq = await cmdPeer.rec.next(isRequest);
    if (!cmdReq.review?.complete) throw new Error("expected complete redacted-command approval");
    expect(cmdReq.review.text).toContain(longCmd);
    expect(cmdReq.review.text).not.toContain("[REDACTED]");
    expect(cmdReq.review.missing).toEqual([]);
    expect(
      await cmdPeer.driver.answer(cmdReq.requestId, "accept", {
        decision: "allow",
        digest: cmdReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => cmdPeer.counts().positive.length === 1);

    // 2. Guard #8: Identical fileChange re-sent with different status and reordered keys keeps request open!
    const repeatPeer = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_rep",
            status: "inProgress",
            changes: [{ path: "a.ts", kind: { type: "update", move_path: null }, diff: "+KEEP" }],
          },
        },
      },
      {
        id: 2,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_rep", grantRoot: "/repo" },
      },
    ]);
    await repeatPeer.start();
    const repReq = await repeatPeer.rec.next(isRequest);
    if (!repReq.review?.complete) throw new Error("expected complete");
    repeatPeer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_rep",
          status: "inProgress_updated",
          changes: [{ diff: "+KEEP", kind: { move_path: null, type: "update" }, path: "a.ts" }],
        },
      },
    });
    expect(repeatPeer.rec.events.filter((e) => e.type === "request_closed")).toHaveLength(0);
    expect(
      await repeatPeer.driver.answer(repReq.requestId, "accept", {
        decision: "allow",
        digest: repReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => repeatPeer.counts().positive.length === 1);

    // 3. Real diff mutation closes old request AND sends actual decline to Codex on the wire
    const mutPeer = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_mut",
            status: "inProgress",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+BEFORE" }],
          },
        },
      },
      {
        id: 3,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_mut", grantRoot: "/repo" },
      },
    ]);
    await mutPeer.start();
    const mutReq = await mutPeer.rec.next(isRequest);
    mutPeer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_mut",
          status: "inProgress",
          changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+AFTER" }],
        },
      },
    });
    await until(() => mutPeer.counts().negative.length === 1);
    expect(mutPeer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: mutReq.requestId,
      reason: "superseded",
    });
    expect(mutPeer.counts().negative).toHaveLength(1);
    expect(mutPeer.counts().positive).toHaveLength(0);

    // 4. Inline changes alone (no cached started) approve cleanly; conflicting inline vs cached fails closed
    const inlinePeer = makeCodexPeer([
      {
        id: 4,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_inline_only",
          fileChanges: { "a.ts": { diff: "+INLINE_A" } },
        },
      },
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_inline_conflict",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+CACHED_B" }],
          },
        },
      },
      {
        id: 5,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_inline_conflict",
          fileChanges: { "a.ts": { diff: "+INLINE_A" } },
        },
      },
    ]);
    await inlinePeer.start();
    await until(() => inlinePeer.rec.events.filter(isRequest).length === 2);
    const [inlineReq, conflictReq] = inlinePeer.rec.events.filter(isRequest);
    if (!inlineReq?.review?.complete) throw new Error("expected complete inline-only");
    expect(inlineReq.review.text).toContain("+INLINE_A");
    expect(conflictReq?.review?.complete).toBe(false);
    expect(
      conflictReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel"),
    ).toBe(true);
  });

  // Finding E (Rule 4): write failure (destroyed pipe & sync throw) returns false, closes request, ends wait
  it("E. reports false, closes request, and retires process on destroyed stdin or synchronous write error", async () => {
    // 1. Claude destroyed stdin -> answer returns false, request_closed emitted, turn fails
    const claudePeer = makeClaudePeer([
      {
        type: "control_request",
        request_id: "ctl_dead",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo hi", cwd: "/repo" },
        },
      },
    ]);
    await claudePeer.start();
    const clReq = await claudePeer.rec.next(isRequest);
    if (!clReq.review?.complete) throw new Error("expected complete");
    claudePeer.child()?.stdin.destroy();
    expect(
      await claudePeer.driver.answer(clReq.requestId, "allow", {
        decision: "allow",
        digest: clReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(claudePeer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: clReq.requestId,
      reason: "cancelled",
    });
    expect((await claudePeer.rec.turn(1)).state).toBe("failed");
    expect(claudePeer.counts().positive).toHaveLength(0);

    // 2. Codex synchronous write throw -> answer returns false, request_closed emitted, turn fails, 0 written
    const codexPeer = makeCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, command: "echo hi", cwd: "/repo" },
      },
    ]);
    await codexPeer.start();
    const cxReq = await codexPeer.rec.next(isRequest);
    if (!cxReq.review?.complete) throw new Error("expected complete");
    const cxChild = codexPeer.child();
    if (!cxChild) throw new Error("expected child");
    cxChild.stdin.write = () => {
      throw new Error("EPIPE");
    };
    expect(
      await codexPeer.driver.answer(cxReq.requestId, "accept", {
        decision: "allow",
        digest: cxReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(codexPeer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: cxReq.requestId,
      reason: "cancelled",
    });
    expect((await codexPeer.rec.turn(1)).state).toBe("failed");
    expect(codexPeer.counts().positive).toHaveLength(0);

    // 3. ACP destroyed stdin -> answer returns false, request_closed emitted, turn fails
    const acpPeer = makeAcpPeer([
      {
        id: 1,
        toolCall: { title: "Run", kind: "execute", rawInput: { command: "echo hi", cwd: "/repo" } },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await acpPeer.start();
    const acpReq = await acpPeer.rec.next(isRequest);
    if (!acpReq.review?.complete) throw new Error("expected complete");
    acpPeer.child()?.stdin.destroy();
    expect(
      await acpPeer.driver.answer(acpReq.requestId, "o1", {
        decision: "allow",
        digest: acpReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(acpPeer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: acpReq.requestId,
      reason: "cancelled",
    });
    expect((await acpPeer.rec.turn(1)).state).toBe("failed");
  });

  // Finding F (Rule 5): Claude non-object input fails capture; __proto__ own key preserved verbatim
  it("F. fails capture on Claude non-object input (array/null) and preserves own __proto__ key verbatim", () => {
    for (const badInput of [["array"], null, "str", 42]) {
      const res = captureClaudeApproval(
        { subtype: "can_use_tool", tool_name: "Bash", input: badInput },
        "/launch",
      );
      expect(res.captured.kind).toBe("request");
      if (res.captured.kind !== "request") throw new Error("expected request");
      expect(res.captured.review).toMatchObject({
        complete: false,
        reason: "capture_failed",
        scopes: {},
      });
      expect(res.captured.options.map((o) => o.id)).toEqual(["deny"]);
    }

    const withProto = JSON.parse(
      '{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo ok","cwd":"/repo"},"__proto__":{"mark":"PROTO_SENTINEL"}}',
    ) as Record<string, unknown>;
    const ok = captureClaudeApproval(withProto, "/launch");
    expect(ok.captured.kind).toBe("request");
    if (ok.captured.kind !== "request" || !ok.captured.review.complete) {
      throw new Error("expected complete");
    }
    expect(ok.captured.review.text).toContain("PROTO_SENTINEL");
    expect(ok.captured.review.text).toContain('"__proto__"');
  });

  // Section 4 remaining 6 green guards (#10 identical-digest swap, #11 direct settled/cancel/re-entry,
  // #12 foreign-thread resolved, #14 foreign-turn started flooding, #16 UTF-16 keeps positive option & complete)
  it("guards #10, #11, #12, #14, #16: closes all remaining mutation blind spots", async () => {
    // Guard #10: identical review.text & identical digest swapped between two entries must return false
    const samePeer = makeCodexPeer([
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, command: "echo identical", cwd: "/repo" },
      },
      {
        id: 2,
        method: "item/commandExecution/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, command: "echo identical", cwd: "/repo" },
      },
    ]);
    await samePeer.start();
    await until(() => samePeer.rec.events.filter(isRequest).length === 2);
    const [s1, s2] = samePeer.rec.events.filter(isRequest);
    if (!s1?.review?.complete || !s2?.review?.complete) throw new Error("expected complete");
    expect(s1.review.digest).toBe(s2.review.digest);
    const sameMap = (samePeer.driver as unknown as { requests: Map<string, LiveApprovalEntry> })
      .requests;
    const entry2 = sameMap.get(s2.requestId);
    if (entry2) sameMap.set(s1.requestId, entry2);
    expect(
      await samePeer.driver.answer(s1.requestId, "accept", {
        decision: "allow",
        digest: s1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(samePeer.counts().positive).toHaveLength(0);

    // Guard #11: direct entry.deliver repeat, cancel-then-deliver, and synchronous re-entry
    let deliverCalls = 0;
    let reentryResult: boolean | undefined;
    let ref: LiveApprovalEntry | undefined;
    const e1 = createLiveApproval({
      requestId: "r-oneshot",
      identity: { epoch: 1, nativeRequestId: 1 },
      options: [{ id: "allow", decision: "allow" }],
      review: undefined,
      deliver: () => {
        deliverCalls += 1;
        if (deliverCalls === 1) reentryResult = ref?.deliver("allow");
        return true;
      },
    });
    ref = e1;
    expect(e1.deliver("allow")).toBe(true);
    expect(reentryResult).toBe(false);
    expect(e1.deliver("allow")).toBe(false);
    expect(deliverCalls).toBe(1);

    let cancelCalls = 0;
    let postCancelDeliver = 0;
    const e2 = createLiveApproval({
      requestId: "r-cancel-first",
      identity: { epoch: 1, nativeRequestId: 2 },
      options: [{ id: "allow", decision: "allow" }],
      review: undefined,
      deliver: () => {
        postCancelDeliver += 1;
        return true;
      },
      cancel: () => {
        cancelCalls += 1;
        return true;
      },
    });
    expect(e2.cancel?.()).toBe(true);
    expect(e2.deliver("allow")).toBe(false);
    expect(cancelCalls).toBe(1);
    expect(postCancelDeliver).toBe(0);

    // Guard #12: serverRequest/resolved for another thread must NOT close current thread's request
    const resPeer = makeCodexPeer([
      {
        id: 7,
        method: "item/commandExecution/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, command: "echo stay", cwd: "/repo" },
      },
    ]);
    await resPeer.start();
    const resReq = await resPeer.rec.next(isRequest);
    if (!resReq.review?.complete) throw new Error("expected complete");
    resPeer.inject({ method: "serverRequest/resolved", params: { threadId: THR_B, requestId: 7 } });
    expect(resPeer.rec.events.filter((e) => e.type === "request_closed")).toHaveLength(0);
    expect(
      await resPeer.driver.answer(resReq.requestId, "accept", {
        decision: "allow",
        digest: resReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => resPeer.counts().positive.length === 1);

    // Guard #14: foreign-turn started notifications cannot consume current turn's fileChange cache budget
    const floodFrames: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 25; i += 1) {
      floodFrames.push({
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: "turn_OLD",
          item: {
            type: "fileChange",
            id: `old_fc_${i}`,
            changes: [
              { path: `old${i}.ts`, kind: { type: "update" }, diff: `+${"q".repeat(60_000)}` },
            ],
          },
        },
      });
    }
    floodFrames.push(
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_current",
            changes: [
              {
                path: "cur.ts",
                kind: { type: "update" },
                diff: `+${"C".repeat(50_000)}_CURRENT_OK`,
              },
            ],
          },
        },
      },
      {
        id: 8,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_current", grantRoot: "/repo" },
      },
    );
    const floodPeer = makeCodexPeer(floodFrames);
    await floodPeer.start();
    const curReq = await floodPeer.rec.next(isRequest);
    if (!curReq.review?.complete) throw new Error("expected complete current-turn patch");
    expect(curReq.review.text).toContain("CURRENT_OK");
    expect(curReq.review.missing).toEqual([]);
    expect(
      await floodPeer.driver.answer(curReq.requestId, "accept", {
        decision: "allow",
        digest: curReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => floodPeer.counts().positive.length === 1);

    // Guard #16: 101-emoji title keeps complete=true, original digest, and positive allow option
    const text = JSON.stringify({ tool: "Bash", input: { command: "a", cwd: "/" } }, null, 2);
    const digest = externalReviewDigest(text);
    const [ev] = toExternalEvents(
      {
        type: "request",
        purpose: "approval",
        requestId: "req-emoji-complete",
        title: "😀".repeat(101),
        options: [
          { id: "allow", decision: "allow", label: { zh: "😀".repeat(101), en: "😀".repeat(101) } },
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
    expect(() => parseExternalEvents([ev])).not.toThrow();
    if (ev?.type !== "external_request") throw new Error("expected external_request");
    expect(ev.payload.review?.complete).toBe(true);
    expect(ev.payload.review?.digest).toBe(digest);
    expect(ev.payload.options.map((o) => o.id)).toEqual(["allow", "deny"]);
    expect(ev.payload.title.length).toBeLessThanOrEqual(EXTERNAL_EVENT_LIMITS.titleChars);
  });

  // Normal happy-path matrix: plain command, network approval on wire, large valid patch (~50 KB),
  // sequential large patches freed by item/completed, and turn-wide overflow flag when unretained IDs > 256
  it("happy paths + unretained-ID overflow: approves normal command, real network, large patch, sequential completed patches, and fails closed past 256 unretained IDs", async () => {
    // 1. Sequential 20 x 55 KB completed patches (> 1 MiB total over turn) release budget so #21 approves;
    //    also approve plain command and real-shape network request on the same peer.
    const frames: Array<Record<string, unknown>> = [
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "cmd_plain",
          command: "pnpm test",
          cwd: "/repo",
        },
      },
      {
        id: 2,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "net_wire",
          approvalId: "ap_net",
          networkApprovalContext: { host: "registry.npmjs.org", protocol: "https" },
          availableDecisions: [
            "accept",
            "acceptForSession",
            {
              applyNetworkPolicyAmendment: {
                network_policy_amendment: { host: "registry.npmjs.org", action: "allow" },
              },
            },
            "cancel",
          ],
        },
      },
    ];
    for (let i = 0; i < 20; i += 1) {
      frames.push(
        {
          method: "item/started",
          params: {
            threadId: THR_A,
            turnId: TURN_T,
            item: {
              type: "fileChange",
              id: `fc_seq_${i}`,
              status: "inProgress",
              changes: [
                { path: `seq${i}.ts`, kind: { type: "update" }, diff: `+${"s".repeat(55_000)}` },
              ],
            },
          },
        },
        {
          method: "item/completed",
          params: {
            threadId: THR_A,
            turnId: TURN_T,
            item: { type: "fileChange", id: `fc_seq_${i}`, status: "completed", changes: [] },
          },
        },
      );
    }
    const bigValidDiff = `+${"L".repeat(50_000)}_END_MARKER`;
    frames.push(
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_large_valid",
            status: "inProgress",
            changes: [{ path: "big.ts", kind: { type: "update" }, diff: bigValidDiff }],
          },
        },
      },
      {
        id: 3,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_large_valid", grantRoot: "/repo" },
      },
    );

    const peer = makeCodexPeer(frames);
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 3);
    const [plainCmdReq, netReq, largePatchReq] = peer.rec.events.filter(isRequest);
    if (
      !plainCmdReq?.review?.complete ||
      !netReq?.review?.complete ||
      !largePatchReq?.review?.complete
    ) {
      throw new Error("expected all 3 happy-path approvals to be complete");
    }
    expect(plainCmdReq.review.missing).toEqual([]);
    expect(netReq.review.missing).toEqual([]);
    expect(netReq.review.scopes).toEqual({ accept: "turn", "accept-session": "session" });
    expect(largePatchReq.review.missing).toEqual([]);
    expect(largePatchReq.review.text).toContain("_END_MARKER");

    for (const [req, optId, decision, digest] of [
      [plainCmdReq, "accept", "allow", plainCmdReq.review.digest],
      [netReq, "accept-session", "allow-session", netReq.review.digest],
      [largePatchReq, "accept", "allow", largePatchReq.review.digest],
    ] as const) {
      expect(
        await peer.driver.answer(req.requestId, optId, {
          decision,
          digest,
          expiresAt: futureExpiry(),
        }),
      ).toBe(true);
    }
    await until(() => peer.counts().positive.length === 3);
    expect(peer.counts().positive).toHaveLength(3);

    // 2. More than 256 unretained items trigger turnOverflowed -> subsequent uncached fileChange fails closed
    const unretainedOverflowFrames: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 260; i += 1) {
      unretainedOverflowFrames.push({
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: `fc_bad_${i}`,
            changes: [{ path: `b${i}.ts`, kind: { type: "update" }, diff: "bad\u0000diff" }],
          },
        },
      });
    }
    unretainedOverflowFrames.push({
      id: 50,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_bad_259", grantRoot: "/repo" },
    });
    const overIdsPeer = makeCodexPeer(unretainedOverflowFrames);
    await overIdsPeer.start();
    const overIdsReq = await overIdsPeer.rec.next(isRequest);
    expect(overIdsReq.review?.complete).toBe(false);
    expect(overIdsReq.review?.reason).toBe("capture_failed");
    expect(overIdsReq.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );
    expect(overIdsPeer.counts().positive).toHaveLength(0);
  });
});
