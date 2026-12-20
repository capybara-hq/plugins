/**
 * The page's copy, zh and en. The zh copy says 本地智能体 and 智能体 (never the Latin word for
 * agent, never 企业).
 */

import type { AgentKind } from "../../daemon/protocol.js";
import type { Text } from "../page-types.js";

const plan = { zh: "计划模式", en: "Plan mode" };
const auto = { zh: "自动审批", en: "Auto approval" };
const edits = { zh: "自动接受编辑", en: "Accept edits" };
const standard = { zh: "默认模式", en: "Default mode" };
const full = { zh: "完全访问", en: "Full access" };
export const MODE_LABELS: Record<AgentKind, Record<string, Text>> = {
  claude: {
    manual: { zh: "手动审批", en: "Manual approval" },
    plan,
    acceptEdits: edits,
    auto,
    bypassPermissions: { zh: "跳过权限检查", en: "Bypass permissions" },
  },
  codex: {
    "read-only": { zh: "只读", en: "Read only" },
    untrusted: { zh: "仅信任安全命令", en: "Ask for untrusted commands" },
    default: standard,
    "full-access": full,
  },
  copilot: { default: standard, plan, "allow-all": full },
  qwen: { default: standard, plan, "auto-edit": edits, auto, yolo: full },
  kimi: { default: standard, plan, yolo: { zh: "自动", en: "Auto" }, auto: full },
  agy: { default: standard, plan, "accept-edits": edits, auto, yolo: full },
};

export const COPY = {
  title: { zh: "本地智能体", en: "Local agents" },
  intro: {
    zh: "把你电脑上的 Claude Code、Codex、Antigravity、GitHub Copilot CLI、Qwen Code 和 Kimi Code CLI 添加为会话的对话对象，并查看各自的用量。",
    en: "Add Claude Code, Codex, Antigravity, GitHub Copilot CLI, Qwen Code and Kimi Code CLI on your own computers as conversation targets, and see their usage.",
  },
  refreshAll: { zh: "刷新全部用量", en: "Refresh all usage" },
  refreshDevice: { zh: "刷新用量", en: "Refresh usage" },
  online: { zh: "在线", en: "Online" },
  offline: { zh: "离线", en: "Offline" },
  offlineMessage: {
    zh: "设备已离线：连接上线后才能添加智能体或查看用量。",
    en: "The device is offline; connect it to add agents or see usage.",
  },
  starting: { zh: "正在启动，请在这台电脑上确认。", en: "Starting; confirm on this computer." },
  agentsLabel: { zh: "本地智能体", en: "Local agents" },
  noDevices: { zh: "还没有个人设备", en: "No personal devices yet" },
  noDevicesHint: {
    zh: "先把你的电脑连接到平台，再回来添加本地智能体。",
    en: "Connect your computer to the platform first, then come back to add local agents.",
  },
  loadFailed: { zh: "载入失败", en: "Could not load" },
  retry: { zh: "重试", en: "Retry" },

  ready: { zh: "就绪", en: "Ready" },
  pending: { zh: "待就绪", en: "Pending" },
  notAdded: { zh: "未添加", en: "Not added" },
  unknown: { zh: "未确认", en: "Checking" },
  notFound: { zh: "未找到", en: "Not found" },
  add: { zh: "添加", en: "Add" },
  remove: { zh: "移除", en: "Remove" },
  defaults: { zh: "默认选项", en: "Defaults" },
  copy: { zh: "复制", en: "Copy" },
  copied: { zh: "已复制", en: "Copied" },

  model: { zh: "模型", en: "Model" },
  effort: { zh: "强度", en: "Effort" },
  mode: { zh: "权限模式", en: "Permission mode" },
  agentDefault: { zh: "智能体自带的默认值", en: "The agent's own default" },
  modeRestart: {
    zh: "默认值只影响新会话。已有会话切换模式时，会停止本地智能体会话并以新模式重新启动。",
    en: "Defaults apply only to new sessions. Switching modes in an existing session stops the local agent and restarts it in the new mode.",
  },
  confirmation: {
    zh: "未开启完全访问时，智能体可能需要你确认。",
    en: "Outside full access, the agent may need your confirmation.",
  },
  risk: {
    zh: "哪些操作有风险由工具提供方判定，即使工具没有更新，判定也可能改变。",
    en: "The vendor decides which actions count as risky. That can change without a tool update.",
  },
  policy: {
    zh: "组织策略可能禁用完全访问。",
    en: "An organization policy can disable full access.",
  },
  unverified: {
    zh: "此工具尚未验证。你可以启动，智能体无法启动。",
    en: "This tool is unverified. You can start it, but agents cannot start it.",
  },
  newer: {
    zh: "此版本高于已验证版本。你可以启动，智能体无法启动。",
    en: "This version is newer than tested. You can start it, but agents cannot start it.",
  },
  unknownVersion: {
    zh: "无法确定版本。你可以启动，智能体无法启动。",
    en: "The version is unknown. You can start it, but agents cannot start it.",
  },
  save: { zh: "保存", en: "Save" },
  cancel: { zh: "取消", en: "Cancel" },

  usage: { zh: "用量", en: "Usage" },
  usageNotAvailable: { zh: "暂无用量信息", en: "Usage not available" },
  usageMeasuring: { zh: "正在获取用量…", en: "Measuring usage…" },
  low: { zh: "余量不足", en: "Low" },
  actionFailed: {
    zh: "无法完成这个操作，请稍后重试。",
    en: "This could not be done. Try again in a moment.",
  },
} satisfies Record<string, Text>;

export type Copy = Text;

export const detected = (version: string): Text => ({
  zh: `检测到 ${version}`,
  en: `Detected ${version}`,
});
export const percentLeft = (n: number): Text => ({ zh: `剩余 ${n}%`, en: `${n}% left` });
export const resets = (when: string): Text => ({ zh: `${when} 重置`, en: `Resets ${when}` });
