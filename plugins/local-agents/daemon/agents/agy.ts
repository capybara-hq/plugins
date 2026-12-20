import type { AcpDescriptor } from "./types.js";

export const agy: AcpDescriptor<"agy"> = {
  kind: "agy",
  label: "Antigravity",
  binary: "agy",
  minVersion: "1.5.30",
  testedUpTo: "unverified",
  version: (out) => (/^\d+\.\d+\.\d+$/.test(out.trim()) ? out.trim() : undefined),
  acpArgs: ["acp"],
  stripEnv: [],
  accountEnv: ["GOOGLE_CLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS"],
  login: { args: ["login", "--status"], exit: { 0: true, 1: false } },
  loginSteps: "Run `agy` on this computer and sign in with Google.",
  installSteps: "Install or update the Antigravity CLI.",
  models: {
    args: ["models"],
    parse: (out) =>
      out.split("\n").flatMap((line) => {
        const match = /^([A-Za-z0-9][A-Za-z0-9._:-]*)\t+(.+)$/.exec(line.trim());
        return match?.[1] && match[2] ? [{ id: match[1], label: match[2].trim() }] : [];
      }),
  },
  usage: {
    args: ["usage", "--json"],
    parse: () => ({ unsupported: true, reason: "Antigravity usage format has not been verified." }),
  },
  options: {},
  errors: { auth: /authentication required|not logged in|please (sign|log) ?in|login required/i },
  quirks: [
    "The model id includes thinking level.",
    "Legacy set_mode may return no effective mode. Verify on hardware before enabling agent launches.",
    "Always options have no verified session scope.",
  ],
};
