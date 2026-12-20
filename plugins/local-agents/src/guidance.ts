import type { AgentKind } from "../daemon/protocol.js";
import type { Step } from "./page-types.js";

const text = (zh: string, en: string) => ({ zh, en });
export const TOOLS: Record<AgentKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  copilot: "GitHub Copilot CLI",
  qwen: "Qwen Code",
  kimi: "Kimi Code CLI",
};
export const LOGOUT_COMMAND: Partial<Record<AgentKind, string>> = {
  claude: "claude auth logout",
  codex: "codex logout",
};
export const INSTALL: Record<AgentKind, Step> = {
  qwen: {
    text: text(
      "这台电脑上没有找到 Qwen Code。安装后再添加：",
      "Qwen Code was not found on this device. Install it, then add it again:",
    ),
    command: "npm install -g @qwen-code/qwen-code",
  },
  claude: {
    text: text(
      "这台电脑上没有找到 Claude Code。安装后再添加：",
      "Claude Code was not found on this device. Install it, then add it again:",
    ),
    command: "npm install -g @anthropic-ai/claude-code",
  },
  codex: {
    text: text(
      "这台电脑上没有找到 Codex。安装后再添加：",
      "Codex was not found on this device. Install it, then add it again:",
    ),
    command: "npm install -g @openai/codex",
  },
  copilot: {
    text: text(
      "这台电脑上没有找到 GitHub Copilot CLI。安装后再添加：",
      "GitHub Copilot CLI was not found on this device. Install it, then add it again:",
    ),
    command: "npm install -g @github/copilot",
  },
  kimi: {
    text: text(
      "请安装新版 Kimi Code CLI，然后再添加。",
      "Install the current Kimi Code CLI, then add it again.",
    ),
    command: "npm install -g @moonshot-ai/kimi-code",
  },
  agy: {
    text: text(
      "这台电脑上没有找到 Antigravity（agy）。请安装它，并确认 agy 在终端的 PATH 中，然后再添加。",
      "Antigravity (agy) was not found on this device. Install it and make sure agy is on the terminal's PATH, then add it again.",
    ),
  },
};

export const LOGIN_COMMAND: Record<AgentKind, string> = {
  claude: "claude",
  codex: "codex login",
  kimi: "kimi login",
  agy: "agy",
  copilot: "copilot login",
  qwen: "qwen",
};

export const UPGRADE_COMMAND: Partial<Record<AgentKind, string>> = {
  copilot: "npm install -g @github/copilot@latest",
  kimi: "npm install -g @moonshot-ai/kimi-code@latest",
  claude: "claude update",
  qwen: "npm install -g @qwen-code/qwen-code@latest",
  codex: "npm install -g @openai/codex@latest",
};
