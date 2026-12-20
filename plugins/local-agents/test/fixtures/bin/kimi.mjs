#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

appendFileSync(
  join(process.env.FAKE_STATE_DIR, "calls"),
  JSON.stringify([process.argv.slice(2), process.env.KIMI_CODE_NO_AUTO_UPDATE]) + "\n",
);
if (!["--version", "acp"].includes(process.argv[2])) process.exit(4);
process.env.FAKE_ACP = JSON.stringify({
  version: "2.9.0",
  name: "Kimi Code CLI",
  ...JSON.parse(process.env.FAKE_ACP ?? "{}"),
});
const file = join(process.env.FAKE_STATE_DIR, "identity");
if (existsSync(file))
  process.env.FAKE_ACP = JSON.stringify({
    ...JSON.parse(process.env.FAKE_ACP),
    name: readFileSync(file, "utf8"),
  });
await import("./acp.mjs");
