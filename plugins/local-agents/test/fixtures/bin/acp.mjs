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
let prompt;
const sessionId = "abc";
const emit = (m) => send({ jsonrpc: "2.0", ...m });
const update = (data, sid = sessionId) =>
  emit({ method: "session/update", params: { sessionId: sid, update: data } });
const ask = () =>
  emit({
    id: 42,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { title: "Act" },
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
  options: ["default", "auto", "plan", "m", "high"].map((value) => ({ value })),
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
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: cfg.load ? {} : { resume: {} },
        },
      });
    case "session/load":

    case "session/new":
    case "session/resume":
      if (method === "session/load") {
        update(text);
        ask();
      }
      return reply({
        sessionId,
        modes,
        models: { availableModels: [{ modelId: "m" }] },
        configOptions: cfg.config ? configOptions : undefined,
      });
    case "session/set_config_option":
      if (!cfg.stuck)
        configOptions.find((o) => o.id === params.configId).currentValue = params.value;
      return reply({ configOptions: cfg.omitMode ? [] : configOptions });
    case "session/set_model":
      return reply({});
    case "session/set_mode":
      if (cfg.stuck) update({ sessionUpdate: "current_mode_update", currentModeId: "auto" });
      return reply({});
    case "session/prompt":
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
      return reply({ stopReason: cfg.stop ?? "end_turn" });
    case "session/cancel":
      if (!cfg.hang) emit({ id: prompt, result: { stopReason: "cancelled" } });
      return;
    default:
      if (id === 42 && prompt && msg.result?.outcome.outcome === "selected")
        emit({ id: prompt, result: { stopReason: "end_turn" } });
  }
});
