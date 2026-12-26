import type { AcpDescriptor } from "./types.js";

export const copilot: AcpDescriptor<"copilot"> = {
  kind: "copilot",
  label: "GitHub Copilot CLI",
  binary: "copilot",
  minVersion: "1.0.60",
  testedUpTo: "unverified",
  version: (out) => /^GitHub Copilot CLI (\d+\.\d+\.\d+)\.?$/m.exec(out.trim())?.[1],
  acpArgs: ["--acp", "--stdio"],
  stripEnv: ["COPILOT_ALLOW_ALL"],
  accountEnv: ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_PROVIDER_BASE_URL", "COPILOT_PROVIDER_API_KEY"],
  login: null,
  loginSteps:
    "Run `copilot login` on this computer, set GH_TOKEN or GITHUB_TOKEN for an account with Copilot, or configure a provider with COPILOT_PROVIDER_*.",
  installSteps: "Install GitHub Copilot CLI with `npm install -g @github/copilot`.",
  options: {},
  errors: {},
  quirks: [
    "An enterprise policy can disable --allow-all. Verify the refusal text on hardware.",
    "Legacy set_mode may return no effective mode. Verify on hardware before enabling agent launches.",
    "The scope of allow_always has not been verified.",
  ],
};
