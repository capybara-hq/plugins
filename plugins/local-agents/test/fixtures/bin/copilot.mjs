#!/usr/bin/env node
// The real CLI treats the presence of this variable as permission to skip prompts.
if ("COPILOT_ALLOW_ALL" in process.env) process.exit(8);
process.env.FAKE_ACP = JSON.stringify({
  version: "GitHub Copilot CLI 1.0.60",
  current: "autopilot",
  offered: ["agent", "autopilot", "plan"],
  change: true,
  ...JSON.parse(process.env.FAKE_ACP ?? "{}"),
});
await import("./acp.mjs");
