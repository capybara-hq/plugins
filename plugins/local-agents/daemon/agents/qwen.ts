import type { AcpDescriptor } from "./types.js";

export const qwen: AcpDescriptor<"qwen"> = {
  kind: "qwen",
  label: "Qwen Code",
  binary: "qwen",
  minVersion: "0.6.1",
  testedUpTo: "unverified",
  version: (out) => (/^\d+\.\d+\.\d+$/.test(out.trim()) ? out.trim() : undefined),
  acpArgs: ["--acp"],
  stripEnv: [],
  accountEnv: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL"],
  login: null,
  loginSteps:
    "Run `qwen` on this computer and use `/auth` to sign in with Qwen OAuth or configure an OpenAI-compatible provider.",
  installSteps: "Run `npm install -g @qwen-code/qwen-code`.",
  // These ids change approval policy beyond the current action. Even a tool
  // misclassifying one as allow_once must never offer it as a one-time choice.
  options: {
    modeChanging: [
      "proceed_always",
      "proceed_always_project",
      "proceed_always_user",
      "proceed_once_and_switch_to_default",
    ],
  },
  errors: { auth: /authRequired|authentication required|not logged in/i },
  quirks: [
    "Trusted folders may default to auto. Every SDK mode supplies an explicit approval flag.",
    "The CLI removed auth status. Unknown login is expected.",
    "Usage is only available through the interactive /stats command.",
  ],
};
