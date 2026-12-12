import { CONVERSATION_TARGET_EXTENSION_POINT, defineExtension } from "@capybara-hq/plugin-sdk";
import { createMirror } from "./mirror.js";
import { registerPage } from "./page.js";
import { PAGE } from "./page-types.js";
import { SERVICE, serviceSpecLoader } from "./service.js";
import { pgStore } from "./store.js";
import { createTarget } from "./target.js";

/**
 * Coding agents installed on the person's own computer (Claude Code, Codex, Antigravity) as
 * conversation targets (`conversation-target@1`). The agents run behind a host service (`agents`)
 * on the person's device; this extension reaches it through `ctx.deviceAccess` with the kernel's
 * person handle, mirrors its events into the external conversations (`ctx.conversations`) and
 * keeps what it must remember in its tables, never in process memory.
 */
export default defineExtension({
  name: "local-agents",
  version: "0.1.0-rc.7",
  sdk: "^0.1.0-rc.116",
  // the literal: the plugin check reads it to allow ctx.conversations for a target provider
  provides: [
    {
      value: "conversation-target@1",
      purpose: {
        zh: "把本人电脑上已添加的编程智能体（Claude Code、Codex、Antigravity）作为会话对象，接收会话消息并返回它们的回复",
        en: "Offers the coding agents added on the person's own computer (Claude Code, Codex, Antigravity) as conversation targets that receive the conversation's messages and return their replies",
      },
    },
  ],
  ui: [
    {
      id: PAGE,
      title: { zh: "本地智能体", en: "Local agents" },
      slot: "org.page",
      kind: "component",
      frame: "page",
      nav: "primary",
    },
  ],
  permissions: {
    client: {
      purpose: {
        zh: "在成员的浏览器中运行「本地智能体」页面的代码，用于添加智能体和查看其用量",
        en: "Runs the code of the Local agents page in members' browsers, where they add agents and see their usage",
      },
    },
    ui: {
      components: [
        {
          value: PAGE,
          purpose: {
            zh: "在组织导航中显示「本地智能体」页面，列出本人设备上检测到和已添加的智能体",
            en: "Shows the Local agents page in the org navigation, listing the agents detected and added on the person's devices",
          },
        },
      ],
    },
    deviceAccess: {
      signingTexts: {
        "start-mode": {
          en: "Start {agent} in {mode} mode in {root}",
          zh: "在 {root} 以 {mode} 模式启动 {agent}",
        },
        "allow-request": { en: "Allow {agent} to {action}", zh: "允许 {agent}：{action}" },
        "delegate-agents": {
          en: "Let Capybara agents start {agent} in {modes} mode in {roots} until {expires}. In this mode the session acts with your full power on this computer inside those directories.",
          zh: "到 {expires} 之前，允许 Capybara 智能体在 {roots} 以 {modes} 模式启动 {agent}。这个模式下，会话在这些目录里拥有你在这台电脑上的全部权限。",
        },
      },
      services: [
        {
          value: SERVICE,
          purpose: {
            zh: "通过本人设备上的 agents 服务启动和控制本地智能体会话、检测已安装的智能体并读取用量",
            en: "Starts and controls local agent sessions, detects the installed agents and reads their usage through the agents service on the person's device",
          },
        },
      ],
      hostServices: [
        {
          value: SERVICE,
          purpose: {
            zh: "在本人电脑上沙箱之外运行本地智能体程序，读写其项目文件并执行命令",
            en: "Runs the local agent programs outside the sandbox on the person's own computer, where they read and write project files and run commands",
          },
        },
      ],
    },
  },
  migrations: {
    path: "../migrations",
    tables: [
      {
        value: "added_agents",
        purpose: {
          zh: "保存成员在自己设备上添加的智能体及其默认模型、推理强度和模式",
          en: "Stores the agents each member added on their own devices with their default model, effort and mode",
        },
      },
      {
        value: "device_state",
        purpose: {
          zh: "保存每台设备最近一次上报的已检测智能体，以及服务无法访问时的原因",
          en: "Stores what each device last reported: the agents it detected and why its service could not be reached",
        },
      },
      {
        value: "agent_usage",
        purpose: {
          zh: "保存每个已添加智能体最近一次测得的用量及据此生成的提示",
          en: "Stores each added agent's last measured usage report and the hint computed from it",
        },
      },
      {
        value: "refresh_claims",
        purpose: {
          zh: "在多个副本之间协调后台刷新，保证同一设备的同一项检测同时只运行一次",
          en: "Coordinates background refreshes across replicas so each device and probe runs one refresh at a time",
        },
      },
      {
        value: "conversations",
        purpose: {
          zh: "保存本插件服务的外部会话：所属成员与设备、启动选项，以及已同步的最后一条事件",
          en: "Stores the external conversations this plugin serves: their owner and device, start options and the last mirrored event",
        },
      },
      {
        value: "pending_deletes",
        purpose: {
          zh: "记录已删除、但设备尚未清理其会话记录的会话，待下次连上该设备时再删除",
          en: "Records deleted conversations whose session the device has not removed yet, delivered on the next contact with that device",
        },
      },
    ],
  },
  setup(ctx) {
    const store = pgStore(() => ctx.db);
    const spec = serviceSpecLoader();
    registerPage(ctx, store, spec);
    ctx.provide(
      CONVERSATION_TARGET_EXTENSION_POINT,
      createTarget({
        store,
        deviceAccess: ctx.deviceAccess,
        conversations: ctx.conversations,
        spec,
        log: ctx.log,
      }),
    );
    ctx.deviceAccess.onServiceEvent(
      SERVICE,
      createMirror({ store, conversations: ctx.conversations, log: ctx.log }),
    );
  },
});
