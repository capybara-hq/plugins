#!/usr/bin/env node
// A trusted folder could supply auto unless the driver explicitly passes a mode.
const cfg = JSON.parse(process.env.FAKE_ACP ?? "{}");
const args = process.argv.slice(2);
const mode = args[1] === "--approval-mode" ? args[2] : "auto";
if (args[0] !== "--version" && args[0] !== "--acp") process.exit(2);
process.env.FAKE_ACP = JSON.stringify({ version: "0.6.1", current: mode, ...cfg });
await import("./acp.mjs");
