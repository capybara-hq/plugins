import { closeSync, openSync, readSync } from "node:fs";
import type { AcpDescriptor } from "./types.js";

// The retired Python package may start a migration installer. Inspect the resolved
// executable before even asking for a version.
function identify(file: string) {
  if (/\/(?:uv\/tools|pipx\/venvs)\//i.test(file)) return "legacy";
  try {
    const fd = openSync(file, "r");
    try {
      const head = Buffer.alloc(256);
      const size = readSync(fd, head, 0, head.length, 0);
      if (!size) return "unknown";
      const prefix = head.toString("utf8", 0, size);
      if (/\bpython|\bpypy|\buv\s+run\b|\bpipx\b|\bconda\b/i.test(prefix)) return "legacy";
      const newline = head.subarray(0, size).indexOf(0x0a);
      if (newline < 0) return "unknown";
      const first = head.toString("utf8", 0, newline);
      return /^#![ \t]*\/(?:[^\s/\0]+\/)*(?:env[ \t]+)?node\r?$/.test(first) ? "ok" : "unknown";
    } finally {
      closeSync(fd);
    }
  } catch {
    return "unknown";
  }
}
export const kimi: AcpDescriptor<"kimi"> = {
  kind: "kimi",
  label: "Kimi Code CLI",
  binary: "kimi",
  minVersion: "2.9.0",
  testedUpTo: "unverified",
  preExecIdentity: identify,
  version(output) {
    const line = output.trim();
    if (/^kimi, version\b/im.test(line)) return "legacy";
    return /^\d+\.\d+\.\d+$/.test(line) ? line : undefined;
  },
  agentName: /^Kimi Code CLI$/,
  acpArgs: ["acp"],
  stripEnv: [],
  env: { KIMI_CODE_NO_AUTO_UPDATE: "1" },
  installSteps: "Install the current Kimi Code CLI with npm install -g @moonshot-ai/kimi-code.",
  login: null,
  loginSteps: "Run `kimi login` on this computer.",
  options: {
    modeChangeNotice: true,
    persistentPattern: /always|session|forever|permanent/i,
    modeChangingPattern: /^plan_/i,
    questionSet(call, options) {
      const raw = call.rawInput;
      return (
        typeof raw === "object" &&
        raw !== null &&
        "type" in raw &&
        raw.type === "question" &&
        options.every(
          // A question marker cannot downgrade even one permission in the set.
          (o) =>
            o.kind === "reject_once" &&
            typeof o.optionId === "string" &&
            !/allow|approv|accept|proceed|^yes$|^plan_/i.test(o.optionId),
        )
      );
    },
    question: (_, o) => o.kind === "reject_once",
  },
  errors: {
    subscription: /your current subscription does not have access to Kimi Code\b/i,
  },
  quirks: [
    "Only Node entry points from the npm distribution are supported. Verify the official installer format on hardware before adding native binaries.",
    "Legacy set_mode can return without reporting the effective mode.",
    "Plan exits, revisions and numbered plan choices remain unavailable pending verification.",
    "Verify the ordinary question marker and session scope on hardware.",
  ],
};
