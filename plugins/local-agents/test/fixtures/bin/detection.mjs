#!/usr/bin/env node
import { appendFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { logStart, readJsonLines, send } from "./common.mjs";

const env = process.env;
const command = process.argv[2];
logStart(command);
if (command === "--version") console.log(env.VERSION ?? "1.2.3");
else if (command === "status") {
  if (env.LOGIN === "signal") process.kill(process.pid, "SIGTERM");
  else if (env.LOGIN === "hang") setInterval(() => {}, 10000);
  else {
    console.log(env.OUTPUT ?? "status");
    process.exitCode = Number(env.LOGIN ?? 0);
  }
} else if (command === "models") console.log("model");
else
  readJsonLines(({ id, method }) => {
    appendFileSync(
      join(env.FAKE_STATE_DIR, "requests"),
      `${JSON.stringify({ method, files: readdirSync("."), pid: process.pid })}\n`,
    );
    if (env.HANG) return;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: Number(env.PROTOCOL ?? 1),
        agentInfo: { name: env.NAME ?? "Sample" },
        agentCapabilities: { loadSession: true },
      },
    });
  });
