import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  EXTERNAL_EVENT_LIMITS,
  externalReviewDigest,
  externalReviewTextBytes,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { descriptors } from "../../../daemon/agents/index.js";
import type { AcpDescriptor } from "../../../daemon/agents/types.js";
import {
  buildAcpOptionCandidates,
  captureAcpApproval,
} from "../../../daemon/drivers/acp/review.js";
import { AcpDriver } from "../../../daemon/drivers/acp.js";
import { ClaudeDriver } from "../../../daemon/drivers/claude.js";
import { captureClaudeApproval } from "../../../daemon/drivers/claude-review.js";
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

function makeFakeClaudePeer(
  requests: Array<{
    request_id: string;
    request: Record<string, unknown>;
  }>,
  opts: { env?: Record<string, string>; waitForAllAnswers?: boolean } = {},
) {
  const machine = fakeMachine([], opts.env ?? {});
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
const requests = ${JSON.stringify(requests)};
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
    for (const r of requests) {
      send({ type: "control_request", request_id: r.request_id, request: r.request });
    }
    return;
  }
  if (m.type === "control_response") {
    answered += 1;
    if (${opts.waitForAllAnswers ? "answered >= requests.length" : "true"}) {
      send({ type: "result", subtype: "success", is_error: false, result: "done", session_id: sessionId });
    }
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
  const start = () =>
    driver.start({
      launch: testLaunch,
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
    wire: () => readWireLines(wirePath),
    positiveCallbacks: () =>
      readWireLines(wirePath).filter(
        (m) =>
          m.type === "control_response" &&
          (m.response as { response?: { behavior?: string } } | undefined)?.response?.behavior ===
            "allow",
      ),
  };
}

function makeFakeCodexPeer(
  requests: Array<{
    id: string | number;
    method: string;
    params: Record<string, unknown>;
  }>,
  opts: { waitForAllAnswers?: boolean } = {},
) {
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "codex-wire.jsonl");
  const scriptPath = join(machine.dir, "codex");
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write("codex-cli 0.171.0-alpha.13.2\\n");
  process.exit(0);
}
const wire = ${JSON.stringify(wirePath)};
const requests = ${JSON.stringify(requests)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
let answered = 0;
let turnId = "turn_1";
let threadId = "thr_1";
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
    for (const r of requests) {
      send({ id: r.id, method: r.method, params: { threadId, turnId, ...r.params } });
    }
    return;
  }
  if (m.method === undefined) {
    answered += 1;
    if (${opts.waitForAllAnswers ? "answered >= requests.length" : "true"}) {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", error: null, items: [] } } });
    }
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
  const start = () =>
    driver.start({
      launch: testLaunch,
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
    wire: () => readWireLines(wirePath),
    positiveCallbacks: () =>
      readWireLines(wirePath).filter((m) => {
        if (m.method !== undefined) return false;
        const r = m.result as Record<string, unknown> | undefined;
        if (!r) return false;
        if (
          r.decision === "accept" ||
          r.decision === "acceptForSession" ||
          r.decision === "approved" ||
          r.decision === "approved_for_session"
        )
          return true;
        if (r.permissions && Object.keys(r.permissions as Record<string, unknown>).length > 0)
          return true;
        if (r.action === "accept") return true;
        return false;
      }),
  };
}

function makeFakeAcpPeer(
  descriptor: AcpDescriptor,
  requests: Array<{
    id: number | string;
    toolCall: Record<string, unknown>;
    options: Array<Record<string, unknown>>;
  }>,
  cfg: { version?: string; name?: string; offered?: string[] } = {},
) {
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "acp-wire.jsonl");
  const scriptPath = join(machine.dir, descriptor.binary);
  const versionLine =
    descriptor.kind === "copilot"
      ? `GitHub Copilot CLI ${cfg.version ?? descriptor.minVersion}`
      : (cfg.version ?? descriptor.minVersion);
  const offered =
    cfg.offered ?? (descriptor.kind === "copilot" ? ["agent", "plan"] : ["default", "plan"]);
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
        agentInfo: { name: ${JSON.stringify(cfg.name ?? descriptor.label)} },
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
        params: { sessionId: "acp_1", toolCall: r.toolCall, options: r.options },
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
  const driver = new AcpDriver(descriptor, { env: machine.env }, rec.sink);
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
    positiveCallbacks: () =>
      readWireLines(wirePath).filter((m) => {
        if (m.method !== undefined) return false;
        const outcome = (
          m.result as { outcome?: { outcome?: string; optionId?: string } } | undefined
        )?.outcome;
        return (
          outcome?.outcome === "selected" && !/reject|cancel|deny/i.test(outcome.optionId ?? "")
        );
      }),
  };
}

describe("exact approval review capture across all six tools", () => {
  it("Claude full: preserves Bash command past 4,000 chars, explicit cwd, separate launch cwd, and session scope", async () => {
    const tail = "echo DANGEROUS_TAIL_SENTINEL_999";
    const command = `echo start && ${"a".repeat(4200)} && ${tail}`;
    const peer = makeFakeClaudePeer([
      {
        request_id: "ctl_full",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command, cwd: "/repo/subdir", extraFlag: true },
          permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash" }] }],
        },
      },
    ]);
    await peer.start();
    const req = await peer.rec.next(isRequest);
    const [ext] = toExternalEvents(req, binding);
    expect(() => parseExternalEvents([ext])).not.toThrow();
    if (ext?.type !== "external_request") throw new Error("expected external_request");
    expect(ext.payload.detail).toBeUndefined();
    expect(ext.payload.requestId).not.toContain("ctl_full");
    const review = ext.payload.review;
    expect(review?.complete).toBe(true);
    if (!review?.complete) throw new Error("expected complete review");
    expect(review.missing).toEqual([]);
    expect(review.scopes).toEqual({ allow: "once", "allow-session": "session" });
    expect(review.text).toContain(tail);
    expect(review.text).toContain("/repo/subdir");
    expect(review.text).toContain(peer.machine.dir);
    expect(review.text).toContain("extraFlag");
    expect(review.digest).toBe(externalReviewDigest(review.text));

    // Unbound legacy allow must be refused with 0 positive callbacks
    expect(await peer.driver.answer(req.requestId, "allow")).toBe(false);
    expect(peer.positiveCallbacks()).toHaveLength(0);

    // Valid digest + unexpired deadline succeeds
    expect(
      await peer.driver.answer(req.requestId, "allow-session", {
        decision: "allow-session",
        digest: review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await peer.rec.turn(1);
    expect(peer.positiveCallbacks()).toHaveLength(1);
  });

  it("Claude omission: Bash with launch cwd only flags missing cwd and drops allow-session", async () => {
    const peer = makeFakeClaudePeer([
      {
        request_id: "ctl_omit",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "rm -rf build" },
          permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash" }] }],
        },
      },
    ]);
    await peer.start();
    const req = await peer.rec.next(isRequest);
    const [ext] = toExternalEvents(req, binding);
    if (ext?.type !== "external_request") throw new Error("expected external_request");
    const review = ext.payload.review;
    expect(review?.complete).toBe(true);
    if (!review?.complete) throw new Error("expected complete review");
    expect(review.missing).toContain("cwd");
    expect(review.text).toMatch(/cwd/i);
    expect(review.scopes).toEqual({ allow: "once" });
    expect(ext.payload.options.map((o) => o.id)).toEqual(["allow", "deny"]);
  });

  it("Codex full: preserves ordered argv including empty entries and explicit cwd", async () => {
    const peer = makeFakeCodexPeer([
      {
        id: "srv_full",
        method: "execCommandApproval",
        params: {
          command: ["sh", "-c", "echo safe", "", "tail_arg"],
          cwd: "/repo/work",
          reason: "run checks",
        },
      },
    ]);
    await peer.start();
    const req = await peer.rec.next(isRequest);
    const [ext] = toExternalEvents(req, binding);
    expect(() => parseExternalEvents([ext])).not.toThrow();
    if (ext?.type !== "external_request") throw new Error("expected external_request");
    expect(ext.payload.detail).toBeUndefined();
    expect(ext.payload.requestId).not.toContain("srv_full");
    const review = ext.payload.review;
    expect(review?.complete).toBe(true);
    if (!review?.complete) throw new Error("expected complete review");
    expect(review.missing).toEqual([]);
    expect(review.text).toContain("''");
    expect(review.text).toContain("tail_arg");
    expect(review.text).toContain("/repo/work");
    expect(review.scopes).toEqual({ accept: "once", "accept-session": "session" });
    expect(review.digest).toBe(externalReviewDigest(review.text));
  });

  it("Codex omission: file approval with only grantRoot and reason flags missing diff and drops accept-session", async () => {
    const peer = makeFakeCodexPeer([
      {
        id: "srv_file",
        method: "item/fileChange/requestApproval",
        params: { grantRoot: "/repo/config", reason: "update settings" },
      },
    ]);
    await peer.start();
    const req = await peer.rec.next(isRequest);
    const [ext] = toExternalEvents(req, binding);
    if (ext?.type !== "external_request") throw new Error("expected external_request");
    const review = ext.payload.review;
    expect(review?.complete).toBe(true);
    if (!review?.complete) throw new Error("expected complete review");
    expect(review.missing).toContain("diff");
    expect(review.scopes).toEqual({ accept: "once" });
    expect(ext.payload.options.map((o) => o.id)).toEqual(["accept", "decline", "abort"]);
  });

  it("Codex turn scope: records grant-turn as turn scope and drops it on omission", () => {
    const full = codexAsk(
      "item/permissions/requestApproval",
      {
        cwd: "/repo",
        reason: "needs network",
        permissions: { network: { enabled: true }, fileSystem: null },
      },
      "/launch",
    );
    expect(full?.review?.complete).toBe(true);
    expect(full?.review?.missing).toEqual([]);
    expect(full?.review?.scopes).toEqual({ "grant-turn": "turn", "grant-session": "session" });

    const omitted = codexAsk(
      "item/permissions/requestApproval",
      { reason: "needs extra access", permissions: {} },
      "/launch",
    );
    expect(omitted?.review?.complete).toBe(true);
    expect(omitted?.review?.missing).toContain("scope");
    expect(omitted?.review?.scopes).toEqual({});
    expect(omitted?.options.map((o) => o.id)).toEqual(["deny"]);
  });

  it("Antigravity pair: full command+cwd vs description without command", async () => {
    const fullPeer = makeFakeAcpPeer(descriptors.agy, [
      {
        id: 1,
        toolCall: {
          toolCallId: "call_1",
          title: "Run tests",
          kind: "execute",
          rawInput: { command: "pnpm test --filter a", cwd: "/repo/app" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await fullPeer.start();
    const fullReq = await fullPeer.rec.next(isRequest);
    const [fullExt] = toExternalEvents(fullReq, binding);
    if (fullExt?.type !== "external_request") throw new Error("expected external_request");
    expect(fullExt.payload.review?.complete).toBe(true);
    expect(fullExt.payload.review?.missing).toEqual([]);
    expect(fullExt.payload.review?.text).toContain("pnpm test --filter a");
    expect(fullExt.payload.review?.text).toContain("/repo/app");

    const omitPeer = makeFakeAcpPeer(descriptors.agy, [
      {
        id: 2,
        toolCall: {
          toolCallId: "call_2",
          title: "Run build",
          kind: "execute",
          rawInput: { description: "Build the project" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await omitPeer.start();
    const omitReq = await omitPeer.rec.next(isRequest);
    const [omitExt] = toExternalEvents(omitReq, binding);
    if (omitExt?.type !== "external_request") throw new Error("expected external_request");
    expect(omitExt.payload.review?.complete).toBe(true);
    expect(omitExt.payload.review?.missing).toContain("command");
    expect(omitExt.payload.review?.scopes).toEqual({ o1: "once" });
  });

  it("Copilot CLI pair: command+network target vs title-only omission", async () => {
    const fullPeer = makeFakeAcpPeer(descriptors.copilot, [
      {
        id: 1,
        toolCall: {
          title: "Fetch docs",
          kind: "execute",
          rawInput: {
            command: "curl https://example.test/docs",
            cwd: "/repo",
            url: "https://example.test/docs",
          },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await fullPeer.start();
    const fullReq = await fullPeer.rec.next(isRequest);
    const [fullExt] = toExternalEvents(fullReq, binding);
    if (fullExt?.type !== "external_request") throw new Error("expected external_request");
    expect(fullExt.payload.review?.complete).toBe(true);
    expect(fullExt.payload.review?.missing).toEqual([]);
    expect(fullExt.payload.review?.text).toContain("https://example.test/docs");

    const omitPeer = makeFakeAcpPeer(descriptors.copilot, [
      {
        id: 2,
        toolCall: { title: "Allow tool action" },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await omitPeer.start();
    const omitReq = await omitPeer.rec.next(isRequest);
    const [omitExt] = toExternalEvents(omitReq, binding);
    if (omitExt?.type !== "external_request") throw new Error("expected external_request");
    expect(omitExt.payload.review?.complete).toBe(true);
    expect(omitExt.payload.review?.missing.length).toBeGreaterThan(0);
    expect(omitExt.payload.review?.scopes).toEqual({ o1: "once" });
  });

  it("Qwen Code pair: edit with path+replacement vs edit path only", async () => {
    const fullPeer = makeFakeAcpPeer(descriptors.qwen, [
      {
        id: 1,
        toolCall: {
          title: "/repo/app.ts",
          kind: "edit",
          rawInput: {
            file_path: "/repo/app.ts",
            old_string: "const a = 1;",
            new_string: "const a = 2;\n// FULL_REPLACEMENT_TAIL",
          },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await fullPeer.start();
    const fullReq = await fullPeer.rec.next(isRequest);
    const [fullExt] = toExternalEvents(fullReq, binding);
    if (fullExt?.type !== "external_request") throw new Error("expected external_request");
    expect(fullExt.payload.review?.complete).toBe(true);
    expect(fullExt.payload.review?.missing).toEqual([]);
    expect(fullExt.payload.review?.text).toContain("FULL_REPLACEMENT_TAIL");

    const omitPeer = makeFakeAcpPeer(descriptors.qwen, [
      {
        id: 2,
        toolCall: {
          title: "/repo/app.ts",
          kind: "edit",
          rawInput: { file_path: "/repo/app.ts" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await omitPeer.start();
    const omitReq = await omitPeer.rec.next(isRequest);
    const [omitExt] = toExternalEvents(omitReq, binding);
    if (omitExt?.type !== "external_request") throw new Error("expected external_request");
    expect(omitExt.payload.review?.complete).toBe(true);
    expect(omitExt.payload.review?.missing).toContain("diff");
  });

  it("Kimi Code pair: full permission, permission without diff, and distinct verified question", async () => {
    const fullPeer = makeFakeAcpPeer(descriptors.kimi, [
      {
        id: 1,
        toolCall: {
          title: "Edit file",
          kind: "edit",
          rawInput: { file_path: "/repo/k.ts" },
          content: [{ type: "diff", path: "/repo/k.ts", oldText: "old", newText: "new-content" }],
        },
        options: [
          { optionId: "approve", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await fullPeer.start();
    const fullReq = await fullPeer.rec.next(isRequest);
    const [fullExt] = toExternalEvents(fullReq, binding);
    if (fullExt?.type !== "external_request") throw new Error("expected external_request");
    expect(fullExt.payload.purpose).toBe("approval");
    expect(fullExt.payload.review?.complete).toBe(true);
    expect(fullExt.payload.review?.missing).toEqual([]);
    expect(fullExt.payload.review?.text).toContain("new-content");

    const omitPeer = makeFakeAcpPeer(descriptors.kimi, [
      {
        id: 2,
        toolCall: {
          title: "Edit file",
          kind: "edit",
          rawInput: { file_path: "/repo/k.ts" },
        },
        options: [
          { optionId: "approve", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await omitPeer.start();
    const omitReq = await omitPeer.rec.next(isRequest);
    const [omitExt] = toExternalEvents(omitReq, binding);
    if (omitExt?.type !== "external_request") throw new Error("expected external_request");
    expect(omitExt.payload.purpose).toBe("approval");
    expect(omitExt.payload.review?.complete).toBe(true);
    expect(omitExt.payload.review?.missing).toContain("diff");

    const questionPeer = makeFakeAcpPeer(descriptors.kimi, [
      {
        id: 3,
        toolCall: {
          title: "Choose format",
          rawInput: { type: "question", prompt: "JSON or YAML?" },
        },
        options: [
          { optionId: "json", name: "JSON", kind: "reject_once" },
          { optionId: "yaml", name: "YAML", kind: "reject_once" },
        ],
      },
    ]);
    await questionPeer.start();
    const qReq = await questionPeer.rec.next(isRequest);
    const [qExt] = toExternalEvents(qReq, binding);
    if (qExt?.type !== "external_request") throw new Error("expected external_request");
    expect(qExt.payload.purpose).toBe("question");
    expect(qExt.payload.review).toBeUndefined();
  });

  it("handles colliding native IDs (x:y and x/y) as distinct public request IDs", async () => {
    const peer = makeFakeClaudePeer(
      [
        {
          request_id: "x:y",
          request: {
            subtype: "can_use_tool",
            tool_name: "Bash",
            input: { command: "echo first", cwd: "/repo" },
          },
        },
        {
          request_id: "x/y",
          request: {
            subtype: "can_use_tool",
            tool_name: "Bash",
            input: { command: "echo second", cwd: "/repo" },
          },
        },
      ],
      { waitForAllAnswers: true },
    );
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 2);
    const [r1, r2] = peer.rec.events.filter(isRequest);
    if (!r1 || !r2) throw new Error("expected two requests");
    expect(r1.requestId).not.toBe(r2.requestId);
    expect(r1.review?.complete && r2.review?.complete).toBe(true);
    if (!r1.review?.complete || !r2.review?.complete) throw new Error("expected complete");
    expect(r1.review.digest).not.toBe(r2.review.digest);

    // Cross-digest reply fails with 0 positive callbacks
    expect(
      await peer.driver.answer(r1.requestId, "allow", {
        decision: "allow",
        digest: r2.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer.positiveCallbacks()).toHaveLength(0);

    // Each request answers its own native controlId
    expect(
      await peer.driver.answer(r2.requestId, "allow", {
        decision: "allow",
        digest: r2.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    expect(
      await peer.driver.answer(r1.requestId, "allow", {
        decision: "allow",
        digest: r1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await peer.rec.turn(1);
    const answeredIds = peer
      .positiveCallbacks()
      .map((m) => (m.response as { request_id: string }).request_id);
    expect(answeredIds).toEqual(["x/y", "x:y"]);
  });

  it("closes old request on same native ID replacement and refuses stale approval", async () => {
    const peer = makeFakeClaudePeer([
      {
        request_id: "ctl_same",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo safe", cwd: "/repo" },
        },
      },
      {
        request_id: "ctl_same",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo changed", cwd: "/repo" },
        },
      },
    ]);
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 2);
    const [first, second] = peer.rec.events.filter(isRequest);
    if (!first || !second) throw new Error("expected two requests");
    expect(first.requestId).not.toBe(second.requestId);
    expect(peer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: first.requestId,
      reason: "superseded",
    });
    if (!first.review?.complete || !second.review?.complete) throw new Error("expected complete");

    // Stale approval for old requestId or old digest on new requestId must not allow
    expect(
      await peer.driver.answer(first.requestId, "allow", {
        decision: "allow",
        digest: first.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(
      await peer.driver.answer(second.requestId, "allow", {
        decision: "allow",
        digest: first.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer.positiveCallbacks()).toHaveLength(0);
  });

  it("reports capture_failed on NUL byte and offers only deny/cancel with empty scopes", async () => {
    const peer = makeFakeClaudePeer([
      {
        request_id: "ctl_nul",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo before\u0000after", cwd: "/repo" },
          permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash" }] }],
        },
      },
    ]);
    await peer.start();
    const req = await peer.rec.next(isRequest);
    const [ext] = toExternalEvents(req, binding);
    expect(() => parseExternalEvents([ext])).not.toThrow();
    if (ext?.type !== "external_request") throw new Error("expected external_request");
    expect(ext.payload.review).toEqual({
      complete: false,
      text: null,
      digest: null,
      reason: "capture_failed",
      missing: [],
      scopes: {},
    });
    expect(ext.payload.options.map((o) => o.id)).toEqual(["deny"]);
  });

  it("cancels via protocol and emits parameter-free approval_unavailable when ACP has no deny/cancel on capture failure", async () => {
    const peer = makeFakeAcpPeer(descriptors.agy, [
      {
        id: 77,
        toolCall: {
          title: "Run",
          kind: "execute",
          rawInput: { command: "echo \u0000bad", cwd: "/repo" },
        },
        options: [{ optionId: "proceed_once", name: "Allow", kind: "allow_once" }],
      },
    ]);
    await peer.start();
    const notice = await peer.rec.next(
      (e): e is Extract<DriverEvent, { type: "notice" }> =>
        e.type === "notice" && e.code === "approval_unavailable",
    );
    const [ext] = toExternalEvents(notice, binding);
    expect(() => parseExternalEvents([ext])).not.toThrow();
    expect(ext).toEqual({
      type: "external_notice",
      payload: { noticeId: expect.any(String), code: "approval_unavailable" },
    });
    expect(Object.keys((ext as { payload: Record<string, unknown> }).payload).sort()).toEqual([
      "code",
      "noticeId",
    ]);
    expect(peer.rec.events.filter(isRequest)).toEqual([]);
    await until(() =>
      peer
        .wire()
        .some(
          (m) =>
            m.id === 77 &&
            (m.result as { outcome?: { outcome?: string } } | undefined)?.outcome?.outcome ===
              "cancelled",
        ),
    );
    expect(peer.positiveCallbacks()).toHaveLength(0);
  });

  it("enforces exact 65,536-byte cap, rejects 65,537 bytes as too_large, and detects final-byte change", async () => {
    // First probe the fixed envelope length for a minimal command to construct exact-cap and +1-byte payloads.
    const probePeer = makeFakeClaudePeer([
      {
        request_id: "ctl_probe",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "X", cwd: "/repo" },
        },
      },
    ]);
    await probePeer.start();
    const probeReq = await probePeer.rec.next(isRequest);
    if (!probeReq.review?.complete) throw new Error("expected complete probe");
    const baseBytes = externalReviewTextBytes(probeReq.review.text) - 1;
    const exactCmd = `${"z".repeat(EXTERNAL_EVENT_LIMITS.reviewBytes - baseBytes - 1)}A`;
    const alteredCmd = `${"z".repeat(EXTERNAL_EVENT_LIMITS.reviewBytes - baseBytes - 1)}B`;
    const overCmd = `${exactCmd}C`;

    const exactPeer = makeFakeClaudePeer([
      {
        request_id: "ctl_exact",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: exactCmd, cwd: "/repo" },
        },
      },
    ]);
    await exactPeer.start();
    const exactReq = await exactPeer.rec.next(isRequest);
    if (!exactReq.review?.complete) throw new Error("expected exact cap to succeed");
    expect(externalReviewTextBytes(exactReq.review.text)).toBe(EXTERNAL_EVENT_LIMITS.reviewBytes);
    const [exactExt] = toExternalEvents(exactReq, binding);
    expect(() => parseExternalEvents([exactExt])).not.toThrow();

    const alteredPeer = makeFakeClaudePeer([
      {
        request_id: "ctl_altered",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: alteredCmd, cwd: "/repo" },
        },
      },
    ]);
    await alteredPeer.start();
    const alteredReq = await alteredPeer.rec.next(isRequest);
    if (!alteredReq.review?.complete) throw new Error("expected altered cap to succeed");
    expect(alteredReq.review.digest).not.toBe(exactReq.review.digest);
    expect(
      await alteredPeer.driver.answer(alteredReq.requestId, "allow", {
        decision: "allow",
        digest: exactReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(alteredPeer.positiveCallbacks()).toHaveLength(0);

    const overPeer = makeFakeClaudePeer([
      {
        request_id: "ctl_over",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: overCmd, cwd: "/repo" },
        },
      },
    ]);
    await overPeer.start();
    const overReq = await overPeer.rec.next(isRequest);
    const [overExt] = toExternalEvents(overReq, binding);
    expect(() => parseExternalEvents([overExt])).not.toThrow();
    if (overExt?.type !== "external_request") throw new Error("expected external_request");
    expect(overExt.payload.review).toEqual({
      complete: false,
      text: null,
      digest: null,
      reason: "too_large",
      missing: [],
      scopes: {},
    });
    expect(overExt.payload.options.map((o) => o.id)).toEqual(["deny"]);
  });

  it("Codex applyPatchApproval preserves every fileChanges value before taking keys", () => {
    const ask = codexAsk(
      "applyPatchApproval",
      {
        cwd: "/repo",
        reason: "patch two files",
        fileChanges: {
          "src/a.ts": { diff: "@@ -1 +1 @@\n-oldA\n+newA_TAIL" },
          "src/b.ts": { diff: "@@ -1 +1 @@\n-oldB\n+newB_TAIL" },
        },
      },
      "/launch",
    );
    expect(ask?.review?.complete).toBe(true);
    if (!ask?.review?.complete) throw new Error("expected complete");
    expect(ask.review.missing).toEqual([]);
    expect(ask.review.text).toContain("newA_TAIL");
    expect(ask.review.text).toContain("newB_TAIL");
    expect(ask.review.scopes).toEqual({ accept: "once", "accept-session": "session" });
  });

  it("requires zero allows across all six tool adapters when a supplied field is removed inside the adapter", () => {
    // 1. Claude Code
    const claudeDropped = captureClaudeApproval(
      {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "echo safe", cwd: "/repo" },
        permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash" }] }],
      },
      "/launch",
      (input) => {
        const { cwd: _dropped, ...rest } = input;
        return rest;
      },
    );
    expect(claudeDropped.captured.kind).toBe("request");
    if (claudeDropped.captured.kind !== "request") throw new Error("expected request");
    expect(claudeDropped.captured.review).toMatchObject({
      complete: false,
      text: null,
      digest: null,
      reason: "capture_failed",
      scopes: {},
    });
    expect(
      claudeDropped.captured.options.every((o) => o.decision === "deny" || o.decision === "cancel"),
    ).toBe(true);

    // 2. Codex
    const codexDropped = codexAsk(
      "execCommandApproval",
      { command: ["sh", "-c", "echo safe"], cwd: "/repo", reason: "check" },
      "/launch",
      (params) => {
        const { cwd: _dropped, ...rest } = params;
        return rest;
      },
    );
    expect(codexDropped?.review).toMatchObject({
      complete: false,
      text: null,
      digest: null,
      reason: "capture_failed",
      scopes: {},
    });
    expect(
      codexDropped?.options.every((o) => o.decision === "deny" || o.decision === "cancel"),
    ).toBe(true);

    // 3–6. ACP tools: Antigravity, Copilot CLI, Qwen Code, Kimi Code
    const acpCases: Array<{
      name: string;
      call: Record<string, unknown>;
      drop: (c: Record<string, unknown>) => Record<string, unknown>;
    }> = [
      {
        name: "Antigravity",
        call: { title: "Run", kind: "execute", rawInput: { command: "pnpm test", cwd: "/repo" } },
        drop: (c) => ({ ...c, rawInput: { command: "pnpm test" } }),
      },
      {
        name: "Copilot CLI",
        call: {
          title: "Fetch",
          kind: "execute",
          rawInput: {
            command: "curl https://example.test",
            cwd: "/repo",
            url: "https://example.test",
          },
        },
        drop: (c) => ({ ...c, rawInput: { command: "curl https://example.test", cwd: "/repo" } }),
      },
      {
        name: "Qwen Code",
        call: {
          title: "/repo/a.ts",
          kind: "edit",
          rawInput: { file_path: "/repo/a.ts", old_string: "a", new_string: "b" },
        },
        drop: (c) => ({ ...c, rawInput: { file_path: "/repo/a.ts" } }),
      },
      {
        name: "Kimi Code",
        call: {
          title: "Edit",
          kind: "edit",
          rawInput: { file_path: "/repo/k.ts" },
          content: [{ type: "diff", path: "/repo/k.ts", oldText: "a", newText: "b" }],
        },
        drop: (c) => {
          const { content: _dropped, ...rest } = c;
          return rest;
        },
      },
    ];
    const candidates = buildAcpOptionCandidates(
      [
        { id: "o1", decision: "allow", label: { zh: "允许", en: "Allow" } },
        { id: "o2", decision: "allow-session", label: { zh: "本会话", en: "Session" } },
        { id: "o3", decision: "deny", label: { zh: "拒绝", en: "Deny" } },
      ],
      new Map([
        ["o1", "allow_once"],
        ["o2", "allow_session"],
        ["o3", "reject_once"],
      ]),
      new Map([
        ["o1", "allow_once"],
        ["o2", "allow_always"],
        ["o3", "reject_once"],
      ]),
    );
    for (const tc of acpCases) {
      const res = captureAcpApproval({
        rawCall: tc.call,
        title: String(tc.call.title),
        purpose: "approval",
        options: candidates,
        launchCwd: "/launch",
        transformCall: tc.drop,
      });
      expect(res.kind, tc.name).toBe("request");
      if (res.kind !== "request") throw new Error("expected request");
      expect(res.review, tc.name).toMatchObject({
        complete: false,
        text: null,
        digest: null,
        reason: "capture_failed",
        scopes: {},
      });
      expect(
        res.options.every((o) => o.decision === "deny" || o.decision === "cancel"),
        tc.name,
      ).toBe(true);
    }
  });

  it("handles Codex colliding native IDs and same-ID replacement without sending stale positive callbacks", async () => {
    const peer = makeFakeCodexPeer(
      [
        {
          id: "1:2",
          method: "item/commandExecution/requestApproval",
          params: { command: "echo first", cwd: "/repo" },
        },
        {
          id: "1/2",
          method: "item/commandExecution/requestApproval",
          params: { command: "echo second", cwd: "/repo" },
        },
        {
          id: "1:2",
          method: "item/commandExecution/requestApproval",
          params: { command: "echo replaced", cwd: "/repo" },
        },
      ],
      { waitForAllAnswers: true },
    );
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 3);
    const [r1, r2, r3] = peer.rec.events.filter(isRequest);
    if (!r1 || !r2 || !r3) throw new Error("expected three requests");
    expect(new Set([r1.requestId, r2.requestId, r3.requestId]).size).toBe(3);
    expect(peer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: r1.requestId,
      reason: "superseded",
    });
    if (!r1.review?.complete || !r2.review?.complete || !r3.review?.complete) {
      throw new Error("expected complete reviews");
    }
    // Stale approval for replaced r1 or with r1's digest on r3 must fail with 0 positive callbacks
    expect(
      await peer.driver.answer(r1.requestId, "accept", {
        decision: "allow",
        digest: r1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(
      await peer.driver.answer(r3.requestId, "accept", {
        decision: "allow",
        digest: r1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer.positiveCallbacks()).toHaveLength(0);
  });

  it("refuses and closes live approval with zero positive callbacks when input or option effect changes after approval", async () => {
    // Claude: simulate tampered frozen payload after approval was issued
    const claudePeer = makeFakeClaudePeer([
      {
        request_id: "ctl_tamper",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "echo safe", cwd: "/repo" },
        },
      },
    ]);
    await claudePeer.start();
    const claudeReq = await claudePeer.rec.next(isRequest);
    if (!claudeReq.review?.complete) throw new Error("expected complete");
    const claudeMap = (
      claudePeer.driver as unknown as {
        requests: Map<string, { payload: unknown; options: unknown }>;
      }
    ).requests;
    const claudeEntry = claudeMap.get(claudeReq.requestId);
    if (!claudeEntry) throw new Error("expected live entry");
    claudeEntry.payload = {
      input: { command: "echo mutated", cwd: "/repo" },
      sessionPermissions: [],
    };
    expect(
      await claudePeer.driver.answer(claudeReq.requestId, "allow", {
        decision: "allow",
        digest: claudeReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(claudePeer.positiveCallbacks()).toHaveLength(0);
    expect(claudePeer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: claudeReq.requestId,
      reason: "superseded",
    });

    // Codex: simulate tampered option effect (wire result changed from accept to acceptForSession)
    const codexPeer = makeFakeCodexPeer([
      {
        id: "srv_tamper",
        method: "item/commandExecution/requestApproval",
        params: { command: "echo safe", cwd: "/repo" },
      },
    ]);
    await codexPeer.start();
    const codexReq = await codexPeer.rec.next(isRequest);
    if (!codexReq.review?.complete) throw new Error("expected complete");
    const codexMap = (
      codexPeer.driver as unknown as {
        requests: Map<string, { options: Array<{ id: string; decision: string; wire: unknown }> }>;
      }
    ).requests;
    const codexEntry = codexMap.get(codexReq.requestId);
    if (!codexEntry) throw new Error("expected live entry");
    codexEntry.options = codexEntry.options.map((o) =>
      o.id === "accept" ? { ...o, wire: { decision: "acceptForSession" } } : o,
    );
    expect(
      await codexPeer.driver.answer(codexReq.requestId, "accept", {
        decision: "allow",
        digest: codexReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(codexPeer.positiveCallbacks()).toHaveLength(0);
    expect(codexPeer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: codexReq.requestId,
      reason: "superseded",
    });

    // ACP: simulate tampered native option mapping after approval
    const acpPeer = makeFakeAcpPeer(descriptors.agy, [
      {
        id: 55,
        toolCall: {
          title: "Run",
          kind: "execute",
          rawInput: { command: "echo safe", cwd: "/repo" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    ]);
    await acpPeer.start();
    const acpReq = await acpPeer.rec.next(isRequest);
    if (!acpReq.review?.complete) throw new Error("expected complete");
    const acpMap = (
      acpPeer.driver as unknown as {
        requests: Map<string, { options: Array<{ id: string; decision: string; wire: string }> }>;
      }
    ).requests;
    const acpEntry = acpMap.get(acpReq.requestId);
    if (!acpEntry) throw new Error("expected live entry");
    acpEntry.options = acpEntry.options.map((o) =>
      o.id === "o1" ? { ...o, wire: "proceed_always" } : o,
    );
    expect(
      await acpPeer.driver.answer(acpReq.requestId, "o1", {
        decision: "allow",
        digest: acpReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(acpPeer.positiveCallbacks()).toHaveLength(0);
    expect(acpPeer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: acpReq.requestId,
      reason: "superseded",
    });
  });
});
