#!/usr/bin/env node
// A fake `codex` (codex-cli 0.171): `--version` and `app-server` (JSON-RPC lines without a
// `jsonrpc` member: initialize, account, rate limits, models, threads, turns and approvals). See
// common.mjs.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  deferred,
  garbage,
  knownSessions,
  loggedOut,
  logStart,
  readJsonLines,
  rememberSession,
  send,
  startChild,
} from "./common.mjs";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write(`${process.env.FAKE_CODEX_BANNER ?? "codex-cli 0.171.0-alpha.13.2"}\n`);
  process.exit(0);
}
if (argv[0] !== "app-server") {
  process.stderr.write("fake codex: only the app server is faked\n");
  process.exit(2);
}
logStart("codex");
startChild();
garbage();

function threadInfo(id, cwd) {
  return {
    id,
    cwd,
    ephemeral: false,
    path: join(cwd, "history"),
    ...JSON.parse(process.env.FAKE_THREAD_FIELDS ?? "{}"),
  };
}

let threadN = 0;
let turnN = 0;
let itemN = 0;
let serverN = 0;
const serverRequests = new Map();
let current; // { turnId, interrupted }

const reply = (id, result) => send({ id, result });
const fail = (id, message) => send({ id, error: { code: -32600, message } });
const notify = (method, params) => send({ method, params });

function completed(threadId, turnId, status, error = null) {
  notify("turn/completed", { threadId, turn: { id: turnId, status, error, items: [] } });
}

async function runTurn(threadId, turnId, text) {
  if (loggedOut) {
    notify("error", {
      threadId,
      turnId,
      willRetry: false,
      error: { message: "Not logged in. Run `codex login`." },
    });
    completed(threadId, turnId, "failed", { message: "Not logged in. Run `codex login`." });
    return;
  }
  if (text === "async question") {
    current = { threadId, turnId, interrupted: deferred() };
    notify("item/completed", {
      threadId,
      turnId,
      item: { type: "agentMessage", id: "call_question", text: "Chinese or English?" },
    });
    notify("item/started", {
      threadId,
      turnId,
      item: { type: "dynamicToolCall", id: "sleep", tool: "clock.sleep" },
    });
    // The asynchronous question was accepted. Sleep until input arrives or the person interrupts.
    await current.interrupted.promise;
    if (current?.turnId === turnId) {
      current = undefined;
      completed(threadId, turnId, "interrupted");
    }
    return;
  }
  if (text.startsWith("hold")) {
    current = { turnId, interrupted: deferred() };
    await current.interrupted.promise;
    current = undefined;
    completed(threadId, turnId, "interrupted");
    return;
  }
  if (text.startsWith("perm") || text.startsWith("other")) {
    const id = `srv_${++serverN}`;
    const answer = deferred();
    serverRequests.set(id, answer);
    if (text.startsWith("perm"))
      send({
        id,
        method: "item/permissions/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "perm_1",
          cwd: "/p",
          reason: "needs the network",
          permissions: { network: { enabled: true }, fileSystem: null },
        },
      });
    else send({ id, method: "item/future/requestSomething", params: { threadId, what: "x" } });
    const result = await answer.promise;
    garbage();
    notify("item/completed", {
      threadId,
      turnId,
      item: {
        type: "agentMessage",
        id: `msg_${++itemN}`,
        text: `answered: ${JSON.stringify(result)}`,
      },
    });
    completed(threadId, turnId, "completed");
    return;
  }
  if (text.startsWith("ask")) {
    const id = `srv_${++serverN}`;
    const answer = deferred();
    serverRequests.set(id, answer);
    send({
      id,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId,
        turnId,
        itemId: "cmd_1",
        command: "rm -rf build",
        cwd: "/p",
        reason: "cleanup",
      },
    });
    const { decision } = await answer.promise;
    const cmd = {
      type: "commandExecution",
      id: "cmd_1",
      command: "rm -rf build",
      status: "inProgress",
    };
    notify("item/started", { threadId, turnId, item: cmd });
    notify("item/completed", {
      threadId,
      turnId,
      item: {
        ...cmd,
        status: decision === "decline" ? "declined" : "completed",
        exitCode: 0,
        aggregatedOutput: "done",
      },
    });
    notify("item/completed", {
      threadId,
      turnId,
      item: { type: "agentMessage", id: `msg_${++itemN}`, text: `answered: ${decision}` },
    });
    completed(threadId, turnId, "completed");
    return;
  }
  const id = `msg_${++itemN}`;
  notify("item/agentMessage/delta", { threadId, turnId, itemId: id, delta: "echo: " });
  notify("item/agentMessage/delta", { threadId, turnId, itemId: id, delta: text });
  notify("item/completed", {
    threadId,
    turnId,
    item: { type: "agentMessage", id, text: `echo: ${text}` },
  });
  completed(threadId, turnId, "completed");
}

readJsonLines((m) => {
  if (m.method === undefined) {
    // a response to one of our requests
    const p = serverRequests.get(m.id);
    serverRequests.delete(m.id);
    p?.resolve(m.result);
    return;
  }
  const p = m.params ?? {};
  if (m.method.startsWith("thread/goal/") && process.env.FAKE_GOAL_LOG) {
    appendFileSync(process.env.FAKE_GOAL_LOG, `${m.method}\n`);
    if (m.method !== "thread/goal/get" || !knownSessions().includes(p.threadId))
      return fail(m.id, "unexpected goal call");
    if (process.env.FAKE_MALFORMED_GOAL)
      return send({ id: m.id, params: {}, result: { goal: null } });
    if (process.env.FAKE_REJECT_GOAL) return fail(m.id, "request refused");
    if (process.env.FAKE_GOAL_NOTIFY)
      notify(process.env.FAKE_GOAL_NOTIFY, { threadId: p.threadId, status: { type: "idle" } });
    return reply(m.id, {
      goal: process.env.FAKE_GOAL_PRESENT
        ? {
            threadId: p.threadId,
            status: "active",
            objective: "Private example",
            createdAt: 1,
            updatedAt: 2,
            timeUsedSeconds: 3,
            tokensUsed: 4,
          }
        : null,
    });
  }
  if (m.method.startsWith("turn/") && process.env.FAKE_TURNS)
    appendFileSync(process.env.FAKE_TURNS, `${JSON.stringify(m)}\n`);
  if (m.method === process.env.FAKE_REFUSE_RPC) {
    fail(m.id, "rate limit exceeded");
    return;
  }
  switch (m.method) {
    case "initialize":
      reply(m.id, {
        userAgent: "fake",
        codexHome: "/nowhere",
        platformFamily: "unix",
        platformOs: "macos",
      });
      return;
    case "initialized":
      return;
    case "account/read":
      if (process.env.FAKE_ACCOUNT) return reply(m.id, JSON.parse(process.env.FAKE_ACCOUNT));
      reply(
        m.id,
        loggedOut
          ? { account: null, userId: null, requiresOpenaiAuth: true }
          : {
              account: {
                type: "chatgpt",
                email: "person@example.com",
                planType: "pro",
                workspaceName: null,
              },
              userId: "u",
              requiresOpenaiAuth: true,
            },
      );
      return;
    case "account/rateLimits/read": {
      const snapshot = {
        limitId: "codex",
        limitName: null,
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1796900000 },
        secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797400000 },
        planType: "pro",
      };
      reply(m.id, { rateLimits: snapshot, rateLimitsByLimitId: { codex: snapshot } });
      return;
    }
    case "model/list":
      if (process.env.FAKE_LISTS) appendFileSync(process.env.FAKE_LISTS, "list");
      reply(m.id, {
        data: process.env.FAKE_MODELS
          ? JSON.parse(process.env.FAKE_MODELS)
          : [
              {
                id: "gpt-fake",
                model: "gpt-fake",
                displayName: "GPT Fake",
                hidden: false,
                supportedReasoningEfforts: [
                  { reasoningEffort: "low" },
                  { reasoningEffort: "high" },
                ],
              },
              {
                id: "gpt-hidden",
                model: "gpt-hidden",
                displayName: "Hidden",
                hidden: true,
                supportedReasoningEfforts: [],
              },
            ],
        nextCursor: null,
      });
      return;
    case "thread/start": {
      const config = join(process.env.FAKE_STATE_DIR, "config.toml");
      if (existsSync(config)) {
        const local = readFileSync(config, "utf8");
        writeFileSync(
          join(process.env.FAKE_STATE_DIR, "effective.json"),
          JSON.stringify({
            approvalPolicy: p.approvalPolicy ?? local.match(/approval_policy = "([^"]+)"/)?.[1],
            sandbox: p.sandbox ?? local.match(/sandbox_mode = "([^"]+)"/)?.[1],
          }),
        );
      }
      const id = `thr_${process.pid}_${++threadN}`;
      rememberSession(id);
      if (process.env.FAKE_START_NOTICE)
        notify(process.env.FAKE_START_NOTICE, { thread: { id: "foreign", cwd: p.cwd } });
      reply(m.id, {
        thread: threadInfo(id, p.cwd),
        model:
          process.env.FAKE_THREAD_MODEL === ""
            ? undefined
            : (process.env.FAKE_THREAD_MODEL ?? p.model ?? "gpt-fake"),
        cwd: p.cwd,
      });
      return;
    }
    case "thread/resume":
      if (!knownSessions().includes(p.threadId)) fail(m.id, `thread not found: ${p.threadId}`);
      else reply(m.id, { thread: threadInfo(p.threadId, p.cwd), cwd: p.cwd });
      return;
    case "turn/start": {
      if (process.env.FAKE_PROMPT) writeFileSync(process.env.FAKE_PROMPT, "prompt");
      const turnId = `turn_${++turnN}`;
      const turn = { id: turnId, status: "inProgress", items: [] };
      if (process.env.FAKE_REPLAY_COMPLETION && turnN === 2) {
        const started = process.env.FAKE_REPLAY_COMPLETION === "legacy" ? { id: turnId } : turn;
        const response = { id: m.id, result: { turn: started } };
        const params = { threadId: p.threadId, turn: { id: "turn_1", status: "completed" } };
        const replay = { method: "turn/completed", params };
        process.stdout.write(`${JSON.stringify(response)}\n${JSON.stringify(replay)}\n`);
      } else reply(m.id, { turn, ...JSON.parse(process.env.FAKE_TURN_OVERRIDES ?? "{}") });
      void runTurn(p.threadId, turnId, p.input.map((i) => i.text).join(""));
      return;
    }
    case "turn/steer": {
      if (!current || current.threadId !== p.threadId || current.turnId !== p.expectedTurnId) {
        fail(m.id, "No matching active turn");
        return;
      }
      const { threadId, turnId } = current;
      const text = p.input[0].text;
      if (text === "race") {
        current = undefined;
        completed(threadId, turnId, "completed");
        fail(m.id, "Turn already completed");
        return;
      }
      if (text === "refuse") {
        fail(m.id, "Cannot steer");
        return;
      }
      if (text === "unknown") {
        reply(m.id, {});
        return;
      }
      if (text !== "late ack") reply(m.id, { turnId });
      if (text === "keep waiting") return;
      current = undefined;
      notify("item/completed", {
        threadId,
        turnId,
        item: { type: "agentMessage", id: "answer", text: `received: ${text}` },
      });
      if (text === "fail") completed(threadId, turnId, "failed", { message: "Failed after input" });
      else completed(threadId, turnId, "completed");
      if (text === "late ack") reply(m.id, { turnId });
      return;
    }
    case "turn/interrupt":
      reply(m.id, {});
      if (current?.turnId === p.turnId) current.interrupted.resolve();
      return;
    default:
      send({ id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } });
  }
});
