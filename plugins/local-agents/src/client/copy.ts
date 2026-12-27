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
  scanning: { zh: "正在检测已安装的智能体…", en: "Looking for installed agents…" },
  selection: {
    zh: "选择要添加的智能体。添加后将打开第一项设置，其他项使用默认权限。",
    en: "Choose agents to add. Settings open for the first one. The others use their default permissions.",
  },
  review: { zh: "首次发送前需要你复核。", en: "Review before sending the first message." },
  "read-only": { zh: "查看和分析项目。", en: "Inspect the project." },
  ask: { zh: "操作前按需请求批准。", en: "Request approval when needed." },
  edits: { zh: "允许修改项目文件。", en: "Allow changes to project files." },
  auto: { zh: "由工具判断哪些操作需要批准。", en: "The tool decides when to ask." },
  full: {
    zh: "工具可直接执行操作。",
    en: "The tool can act without prompting.",
  },
  remaining: { zh: "剩余额度", en: "Remaining quota" },
  check: { zh: "已确认，检查状态", en: "Check confirmation" },
  timeout: {
    zh: "还没收到设备的回复。请检查连接后重试。",
    en: "No reply yet. Check the connection and try again.",
  },
  refreshDevice: { zh: "刷新用量", en: "Refresh usage" },
  online: { zh: "在线", en: "Online" },
  offline: { zh: "离线", en: "Offline" },
  offlineMessage: {
    zh: "设备已离线：连接上线后才能添加智能体或查看用量。",
    en: "The device is offline; connect it to add agents or see usage.",
  },
  checkingService: {
    zh: "正在检查服务状态。如有确认请求，请在设备上查看。",
    en: "Checking service status. If a prompt appears, review it on the device.",
  },
  starting: { zh: "正在启动，请在这台电脑上确认。", en: "Starting; confirm on this computer." },
  noDevices: { zh: "还没有个人设备", en: "No personal devices yet" },
  noDevicesHint: {
    zh: "先把你的电脑连接到平台，再回来添加本地智能体。",
    en: "Connect your computer to the platform first, then come back to add local agents.",
  },
  loadFailed: { zh: "载入失败", en: "Could not load" },
  retry: { zh: "重试", en: "Retry" },

  ready: { zh: "就绪", en: "Ready" },
  unknown: { zh: "未确认", en: "Checking" },
  add: { zh: "添加所选", en: "Add selected" },
  remove: { zh: "移除", en: "Remove" },
  defaults: { zh: "默认选项", en: "Defaults" },
  copy: { zh: "复制", en: "Copy" },
  model: { zh: "模型", en: "Model" },
  effort: { zh: "思考程度", en: "Effort" },
  mode: { zh: "权限模式", en: "Permission mode" },
  scope: {
    zh: "仅用于这台设备上新建的会话。已有会话不受影响。",
    en: "Applies to new conversations on this device only. Existing conversations are unchanged.",
  },
  confirmation: {
    zh: "智能体可能需要你确认。",
    en: "The agent may need your confirmation.",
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

  historical: { zh: "上次记录", en: "Last reading" },
  pending: { zh: "额度待刷新", en: "Quota refresh pending" },
  unsupported: { zh: "此工具不提供额度信息", en: "Quota reporting unsupported" },
  usageNotAvailable: { zh: "暂无用量信息", en: "Usage not available" },
  actionFailed: {
    zh: "无法完成这个操作，请稍后重试。",
    en: "This could not be done. Try again in a moment.",
  },
} satisfies Record<string, Text>;

export const words = (zh: string, en: string): Text => ({ zh, en });
export const UI = {
  ready: words("可用", "Ready"),
  signedOut: words("未登录", "Signed out"),
  unknown: words("登录待确认", "Login unknown"),
  update: words("需要更新", "Update needed"),
  untested: words("版本未验证", "Untested"),
  missing: words("未找到", "Not found"),
  checking: words("检测中", "Checking"),
  hidden: words("已隐藏", "Hidden"),
  restore: words("在详情中恢复", "Restore in details"),
  details: words("查看详情", "Details"),
  start: words("开始对话", "Start chat"),
  settings: words("系统设置", "Settings"),
  add: words("添加", "Add"),
  supported: words("支持的工具", "Supported tools"),
  found: words("在此设备上发现", "Found on this device"),
  device: words("设备", "Devices"),
  back: words("返回", "Back"),
  running: words("运行中", "Running"),
  checkingService: words("检查中", "Checking"),
  waiting: words("等待确认", "Needs consent"),
  restart: words("重启中", "Restarting"),
  seen: words("上次在线", "Last seen"),
  service: words("服务版本", "Service version"),
  check: words("重新检测", "Check again"),
  detection: words("检测", "Detection"),
  checked: words("上次检测", "Last check"),
  all: words("立即检查全部设备", "Check all devices now"),
  notifications: words("通知设置", "Notifications"),
  unknownHint: words("首次使用时检查登录状态。", "Sign-in will be checked at first use."),
  unlisted: words("未列出", "not listed"),
  invalid: words(
    "默认模型已不可用，请重新选择。",
    "Default model unavailable. Choose another model.",
  ),
  other: words("工具默认值", "Tool default"),
  visibility: words("会话入口", "Visibility"),
  show: words("在新会话选择器中显示", "Show in the new conversation picker"),
  visibilityHint: words(
    "隐藏后仍保留本机登记和历史会话。",
    "Hiding the tool keeps its registration and history.",
  ),
  status: words("设备状态", "Device status"),
  version: words("版本", "Version"),
  minimum: words("最低版本", "Minimum"),
  tested: words("已验证至", "Tested up to"),
  path: words("路径", "Path"),
  source: words("安装来源", "Install source"),
  login: words("登录", "Sign in"),
  signedIn: words("已登录", "Signed in"),
  logout: words("退出登录", "Sign out"),
  probe: words("设备检测", "Device check"),
  maintenance: words("维护", "Maintenance"),
  upgrade: words("更新", "Update"),
  drop: words("从 Capybara 移除", "Remove from Capybara"),
  confirm: words("移除登记？", "Remove registration?"),
  keep: words(
    "仅移除这台设备上的登记，保留本地文件和历史会话。",
    "Only this registration will be removed. Local files and conversation history are kept.",
  ),
  reset: words("重置时间", "Resets at"),
  fetched: words("获取于", "Fetched"),
  install: words(
    "请在目标设备的终端安装工具。",
    "Install tools in a terminal on the target device.",
  ),
  allAdded: words("检测到的工具都已添加。", "All detected tools have been added."),
};
export const TIERS = {
  "read-only": words("只读", "Read only"),
  ask: words("询问", "Ask"),
  edits: words("可编辑", "Edits"),
  auto: words("自动", "Auto"),
  full: words("完全访问", "Full access"),
};
export const effortLabel = (id: string) =>
  (
    ({
      low: words("低", "Low"),
      medium: words("中", "Medium"),
      high: words("高", "High"),
      xhigh: words("极高", "Extra high"),
      max: words("最高", "Max"),
    }) as Record<string, Text>
  )[id] ?? words(id, id);
