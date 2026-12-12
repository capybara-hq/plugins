#!/usr/bin/env node
// A fake `agy` (Antigravity 1.5): `--version`, `models`, `-p /usage --output-format json`, and
// `acp` (an ACP agent over JSON-RPC 2.0 lines). See common.mjs.

import {
  configuredMode,
  deferred,
  garbage,
  knownSessions,
  loggedOut,
  logStart,
  readJsonLines,
  recordMode,
  rememberSession,
  send,
  startChild,
} from "./common.mjs";

const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write("1.5.20\n");
  process.exit(0);
}
if (argv[0] === "models") {
  process.stdout.write("Fetching available models...\n");
  if (loggedOut) {
    process.stderr.write("Error: authentication required. Please sign in.\n");
    process.exit(1);
  }
  process.stdout.write("fake-model-high\tFake Model (High)\nfake-model-low\tFake Model (Low)\n");
  process.exit(0);
}
if (argv[0] === "-p" && argv[1] === "/usage") {
  if (loggedOut) {
    process.stderr.write("Error: authentication required. Please sign in.\n");
    process.exit(1);
  }
  const bucket = (id, name, window, remaining, reset, extra = {}) => ({
    id,
    name,
    window,
    remaining_fraction: remaining,
    ...(reset !== undefined && { reset_time: reset }),
    ...extra,
  });
  process.stdout.write(
    `${JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                bucket(
                  "gemini-weekly",
                  "Weekly Limit Remaining",
                  "weekly",
                  0.57,
                  "2026-12-08T10:40:25Z",
                ),
                bucket("gemini-5h", "Five Hour Limit Remaining", "5h", 1, "2026-12-04T21:39:44Z"),
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                bucket("3p-weekly", "Weekly Limit Remaining", "weekly", 0, "2026-12-06T05:32:11Z"),
                bucket("3p-5h", "Five Hour Limit Remaining", "5h", 1, undefined, {
                  disabled: true,
                }),
              ],
            },
          ],
        },
      },
    })}\n`,
  );
  process.exit(0);
}
if (argv[0] !== "acp") {
  process.stderr.write("fake agy: not faked\n");
  process.exit(2);
}
logStart("agy");
startChild();
garbage();

let currentModeId = argv.includes("--dangerously-skip-permissions")
  ? "yolo"
  : (configuredMode() ?? "default");
let sessionN = 0;
let serverN = 0;
const serverRequests = new Map();
let cancel;

const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const update = (sessionId, u) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });

async function prompt(id, sessionId, text) {
  if (loggedOut) {
    fail(id, -32000, "Authentication required");
    return;
  }
  if (text.startsWith("hold")) {
    cancel = deferred();
    await cancel.promise;
    cancel = undefined;
    reply(id, { stopReason: "cancelled" });
    return;
  }
  if (text.startsWith("ask")) {
    const rid = ++serverN;
    const answer = deferred();
    serverRequests.set(rid, answer);
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      title: "rm -rf build",
      kind: "execute",
      status: "pending",
      rawInput: { command: "rm -rf build" },
    });
    send({
      jsonrpc: "2.0",
      id: rid,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: {
          toolCallId: "call_1",
          title: "Run rm -rf build",
          rawInput: { command: "rm -rf build" },
        },
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "proceed_always", name: "Always allow", kind: "allow_always" },
          { optionId: "cancel", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    const r = await answer.promise;
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "removed" } }],
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `answered: ${r.outcome.optionId ?? r.outcome.outcome}` },
    });
    reply(id, { stopReason: "end_turn" });
    return;
  }
  garbage();
  update(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "hmm" },
  });
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "echo: " },
  });
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  reply(id, { stopReason: "end_turn" });
}

const MODES = (process.env.FAKE_AGY_MODES ?? "default,accept-edits,auto,plan").split(",");

readJsonLines((m) => {
  if (m.method === undefined) {
    const p = serverRequests.get(m.id);
    serverRequests.delete(m.id);
    p?.resolve(m.result);
    return;
  }
  const p = m.params ?? {};
  switch (m.method) {
    case "initialize":
      reply(m.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } },
        authMethods: [],
      });
      return;
    case "session/new": {
      const sessionId = `agy_${process.pid}_${++sessionN}`;
      rememberSession(sessionId);
      reply(m.id, {
        sessionId,
        modes: { currentModeId, availableModes: MODES.map((id) => ({ id, name: id })) },
      });
      return;
    }
    case "session/resume":
      if (!knownSessions().includes(p.sessionId))
        fail(m.id, -32002, `Session not found: ${p.sessionId}`);
      else reply(m.id, {});
      return;
    case "session/set_mode":
      if (!MODES.includes(p.modeId)) fail(m.id, -32602, `unknown mode ${p.modeId}`);
      else {
        currentModeId = p.modeId;
        reply(m.id, {});
      }
      return;
    case "session/set_model":
      reply(m.id, {});
      return;
    case "session/prompt":
      recordMode(currentModeId);
      void prompt(m.id, p.sessionId, p.prompt.map((c) => c.text).join(""));
      return;
    case "session/cancel":
      cancel?.resolve();
      return;
    default:
      fail(m.id, -32601, `unknown method ${m.method}`);
  }
});
