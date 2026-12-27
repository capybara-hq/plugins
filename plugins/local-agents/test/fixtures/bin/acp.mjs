#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { logStart, readJsonLines, send } from "./common.mjs";

const cfg = JSON.parse(process.env.FAKE_ACP ?? "{}");
if (process.argv[2] === "--version") {
  if (cfg.timeout) await new Promise((resolve) => setTimeout(resolve, 10000));
  console.log(cfg.version ?? "1.2.3");
  process.exit(cfg.versionExit ?? 0);
}
if (process.argv[2] === "login") process.exit(cfg.login ?? 2);
logStart("acp");
if (process.env.RAISE) process.exit(8);
let prompt, deferredMode;
const sessionId = cfg.sessionId ?? "abc";
const emit = (m) => send({ jsonrpc: "2.0", ...m });
const update = (data, sid = sessionId) =>
  emit({ method: "session/update", params: { sessionId: sid, update: data } });
const ask = (id = 42) =>
  emit({
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: cfg.toolCall ?? { title: "Act" },
      options: cfg.options ?? [{ kind: "allow_once", optionId: "a" }],
    },
  });
const text = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } };
const modes = {
  currentModeId: cfg.current ?? "default",
  availableModes: (cfg.offered ?? ["default", "auto", "plan"]).map((id) => ({ id })),
};
const configOptions = ["mode", "model", "thought_level"].map((category) => ({
  category,
  id: `id-${category}`,
  currentValue: category === "mode" ? modes.currentModeId : "x",
  options: (category === "mode" && cfg.modeOptions
    ? cfg.modeOptions
    : ["default", "auto", "plan", "m", "high"]
  ).map((value) => ({ value })),
}));
readJsonLines((msg) => {
  appendFileSync(join(process.env.FAKE_STATE_DIR, "wire"), `${JSON.stringify(msg)}\n`);
  const { id, method, params } = msg;
  const reply = (result) => emit({ id, result });
  if (method && method === cfg.fail)
    return emit({ id, error: cfg.error ?? { code: -1, message: "missing" } });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: cfg.protocol ?? 1,
        agentInfo: { name: cfg.name ?? "Fake" },
        agentCapabilities: cfg.caps ?? {
          loadSession: true,
          sessionCapabilities: cfg.load ? {} : { resume: {} },
        },
      });
    case "session/load":

    case "session/new":
    case "session/resume":
      if (method === "session/load") {
        update({ ...text, content: { type: "text", text: "HISTORY" } });
        ask();
      }
      return reply({
        sessionId,
        cwd: cfg.sessionCwd,
        modes,
        models: { availableModels: [{ modelId: "m" }] },
        configOptions: cfg.config ? configOptions : undefined,
      });
    case "session/set_config_option":
      if (!cfg.stuck)
        configOptions.find((o) => o.id === params.configId).currentValue = params.value;
      if (params.configId === "id-mode" && cfg.reset) {
        const changed = configOptions.map((o) =>
          o.category === cfg.reset ? { ...o, currentValue: "x" } : o,
        );
        if (!cfg.sameChunk) return reply({ configOptions: changed });
        const lines = [
          { id, result: { configOptions } },
          {
            method: "session/update",
            params: {
              sessionId,
              update: { sessionUpdate: "config_option_update", configOptions: changed },
            },
          },
        ];
        process.stdout.write(
          lines.map((line) => `${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`).join(""),
        );
        return;
      }
      return reply({ configOptions: cfg.omitMode ? [] : configOptions });
    case "session/set_model":
      if (cfg.duringModel)
        update({ sessionUpdate: "current_mode_update", currentModeId: cfg.duringModel });
      return reply({});
    case "session/set_mode":
      if (cfg.deferRestore && prompt) {
        cfg.deferRestore = false;
        deferredMode = () => {
          update({ sessionUpdate: "current_mode_update", currentModeId: params.modeId });
          reply({});
        };
        return;
      }
      if (cfg.change)
        update({ sessionUpdate: "current_mode_update", currentModeId: params.modeId });
      if (cfg.stuck) update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
      return reply({});
    case "session/prompt":
      if (cfg.promptMode)
        update({ sessionUpdate: "current_mode_update", currentModeId: cfg.promptMode });
      if (cfg.cut) {
        if (cfg.cut === "bearer") {
          console.error(`Bearer secret ${".".repeat(1010)}`);
          process.stdin.destroy();
          return;
        }
        console.error(`sk-${"secret".repeat(200)} end`);
        process.stdin.destroy();
        return;
      }
      if (cfg.secret) {
        process.stderr.write(
          Buffer.concat([
            Buffer.from("diagnostic sk-fake_example ghp_sample Bearer sample "),
            Buffer.from([0xe4, 0xb8]),
          ]),
        );
        process.stdin.destroy();
        return;
      }
      if (cfg.flood) {
        const activity = (id, status) =>
          update({
            sessionUpdate: status ? "tool_call_update" : "tool_call",
            toolCallId: String(id),
            status,
            title: "work",
          });
        if (cfg.flood === "exit" || cfg.flood === "error" || cfg.flood === "cancel") {
          for (let i = 0; i < 110; i++) activity(i, "completed");
          update(text);
          if (cfg.flood === "exit") {
            process.stdin.destroy();
            return;
          }
          if (cfg.flood === "cancel") {
            prompt = id;
            return;
          }
          return emit({ id, error: { code: -1, message: "broken" } });
        }
        if (cfg.flood === "text")
          for (let i = 0; i < 500; i++)
            update({ ...text, content: { type: "text", text: "字".repeat(200) } });
        if (cfg.flood === "asks") for (let i = 0; i < 100; i++) ask(100 + i);
        if (cfg.flood === "tools" || cfg.flood === "long") {
          for (let i = 0; i < (cfg.flood === "long" ? 1200 : 2100); i++) {
            activity(i);
            for (let j = 0; j < 4; j++) activity(i, "in_progress");
            activity(i, "completed");
          }
        }
        if (cfg.flood === "same") {
          for (let i = 0; i < 5000; i++) activity(1);
          activity(1, "completed");
        }
        return reply({ stopReason: "end_turn" });
      }
      if (cfg.stderr) {
        console.error("ignore me");
        console.error(`${"字".repeat(500)}END`);
        process.exitCode = 1;
        process.stdin.destroy();
        return;
      }
      prompt = id;
      update(text, "other");
      if (cfg.change) update(cfg.change);
      if (cfg.unknown) emit({ method: "fs/read_text_file", id: 85 });
      if (params.prompt[0].text === "ask") return ask();
      update(text);
      return reply({
        stopReason: cfg.stop ?? "end_turn",
        sessionId: cfg.promptSession,
        cwd: cfg.promptCwd,
      });
    case "session/cancel":
      if (deferredMode) {
        const done = deferredMode;
        deferredMode = undefined;
        done({});
        return;
      }
      if (!cfg.hang) emit({ id: prompt, result: { stopReason: "cancelled" } });
      return;
    default:
      if (id === 42 && prompt && msg.result?.outcome.outcome === "selected")
        emit({ id: prompt, result: { stopReason: "end_turn" } });
  }
});
