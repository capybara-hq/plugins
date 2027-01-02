#!/usr/bin/env node
// A fake `claude` (Claude Code 2.1.x): `--version`, `auth status --json`, and the stream-json mode
// with control requests (initialize, get_usage, interrupt, can_use_tool). See common.mjs.

import { writeFileSync } from "node:fs";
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
const flag = (name) => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};

if (argv[0] === "--version") {
  process.stdout.write(`${process.env.FAKE_VERSION ?? "2.1.325"} (Claude Code)\n`);
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  if (process.env.FAKE_STATUS_UNKNOWN) {
    console.log("{}");
    process.exit(0);
  }
  process.stdout.write(`${JSON.stringify({ loggedIn: !loggedOut, authMethod: "claude.ai" })}\n`);
  process.exit(0);
}
if (!argv.includes("--print") || flag("--input-format") !== "stream-json") {
  process.stderr.write("fake claude: only the stream-json mode is faked\n");
  process.exit(2);
}

// the choices `claude --help` (2.1.325) lists for --permission-mode
const MODES = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"];
const mode = flag("--permission-mode");
if (mode !== undefined && !MODES.includes(mode)) {
  process.stderr.write(
    `error: option '--permission-mode <mode>' argument '${mode}' is invalid. Allowed choices are ${MODES.join(", ")}.\n`,
  );
  process.exit(1);
}

recordMode(
  argv.includes("--dangerously-skip-permissions")
    ? "bypassPermissions"
    : (mode ?? configuredMode()),
);
logStart("claude");
startChild();
garbage();

let sessionId = flag("--session-id");
const resume = flag("--resume");
if (resume !== undefined) {
  if (!knownSessions().includes(resume)) {
    process.stderr.write(`No conversation found with session ID: ${resume}\n`);
    process.exit(1);
  }
  sessionId = resume;
} else if (sessionId !== undefined) rememberSession(sessionId);

let initSent = false;
const init = () => {
  if (initSent) return;
  initSent = true;
  send({
    type: "system",
    subtype: "init",
    session_id: sessionId ?? "probe",
    model: "fake",
    ...(process.env.FAKE_LOCAL_COMMANDS === "1" && { slash_commands: ["/help", "/review"] }),
  });
};

const queue = [];
let running = false;
let interrupted;
let inputId;
const permissions = new Map();
let msgN = 0;
let controlN = 0;

const result = (isError, text, subtype = isError ? "error_during_execution" : "success") =>
  send({
    type: "result",
    user_message_uuid: inputId,
    subtype,
    is_error: isError,
    result: text,
    session_id: sessionId,
  });

async function runTurn(text) {
  running = true;
  init();
  const msg = `msg_${++msgN}`;
  if (loggedOut) {
    send({
      type: "assistant",
      message: { id: msg, content: [{ type: "text", text: "Not logged in · Please run /login" }] },
      parent_tool_use_id: null,
    });
    result(true, "Not logged in · Please run /login", "success");
  } else if (text.startsWith("hold")) {
    interrupted = deferred();
    await interrupted.promise;
    interrupted = undefined;
    result(true, "", "error_during_execution");
  } else if (text.startsWith("ask")) {
    const id = `ctl_${++controlN}`;
    const answer = deferred();
    permissions.set(id, answer);
    send({
      type: "control_request",
      request_id: id,
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "rm -rf build", cwd: process.cwd() },
        tool_use_id: "toolu_1",
        permission_suggestions: [{ type: "addRules", rules: [{ toolName: "Bash" }] }],
      },
    });
    const r = await answer.promise;
    send({
      type: "assistant",
      message: {
        id: msg,
        content: [
          { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "rm -rf build" } },
        ],
      },
      parent_tool_use_id: null,
    });
    send({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: `ran: ${r.behavior}`,
            is_error: false,
          },
        ],
      },
      parent_tool_use_id: null,
    });
    const said = `answered: ${r.behavior}${r.updatedPermissions ? " for the session" : ""}`;
    send({
      type: "assistant",
      message: { id: `${msg}b`, content: [{ type: "text", text: said }] },
      parent_tool_use_id: null,
    });
    result(false, said);
  } else {
    const reply = `echo: ${text}`;
    send({
      type: "stream_event",
      event: { type: "message_start", message: { id: msg } },
      parent_tool_use_id: null,
    });
    send({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "echo: " },
      },
      parent_tool_use_id: null,
    });
    send({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      parent_tool_use_id: null,
    });
    send({
      type: "assistant",
      message: { id: msg, content: [{ type: "text", text: reply }] },
      parent_tool_use_id: null,
    });
    result(false, reply);
  }
  running = false;
  const next = queue.shift();
  if (next !== undefined) void runTurn(next);
}

readJsonLines(
  (m) => {
    if (m.type === "user") {
      if (process.env.FAKE_ECHO) inputId = m.uuid;
      if (process.env.FAKE_PROMPT) writeFileSync(process.env.FAKE_PROMPT, "prompt");
      const text = m.message.content.map((c) => c.text).join("");
      if (running) queue.push(text);
      else void runTurn(text);
      return;
    }
    if (m.type === "control_response") {
      const p = permissions.get(m.response.request_id);
      permissions.delete(m.response.request_id);
      p?.resolve(m.response.response);
      return;
    }
    if (m.type !== "control_request") return;
    const ok = (response = {}) =>
      send({
        type: "control_response",
        response: { subtype: "success", request_id: m.request_id, response },
      });
    switch (m.request.subtype) {
      case "initialize":
        if (process.env.FAKE_INIT) return ok(JSON.parse(process.env.FAKE_INIT));
        ok({
          models: [
            {
              value: "default",
              displayName: "Default (recommended)",
              supportedEffortLevels: ["low", "medium", "high"],
            },
            { value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["low", "max"] },
            {
              value: "claude-haiku-old",
              displayName: "Haiku (no effort)",
              supportedEffortLevels: [],
            },
          ],
          account: { email: "person@example.com", subscriptionType: "max" },
        });
        return;
      case "get_usage":
        ok(
          loggedOut
            ? { rate_limits_available: false, rate_limits: null }
            : {
                subscription_type: "max",
                rate_limits_available: true,
                rate_limits: {
                  five_hour: { utilization: 71.7, resets_at: "2026-12-04T20:20:00.360413+00:00" },
                  seven_day: { utilization: 50, resets_at: "2026-12-08T01:00:00+00:00" },
                  seven_day_opus: null,
                },
              },
        );
        return;
      case "interrupt":
        ok();
        if (!process.env.FAKE_IGNORE_INTERRUPT) interrupted?.resolve();
        return;
      default:
        send({
          type: "control_response",
          response: { subtype: "error", request_id: m.request_id, error: "unknown" },
        });
    }
  },
  () => {
    // stdin closed: a real Claude Code ends once its last turn is done
    const wait = setInterval(() => {
      if (!running) {
        clearInterval(wait);
        process.exit(0);
      }
    }, 10);
  },
);
