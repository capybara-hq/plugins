import { defineExtension } from "@capybara-hq/plugin-sdk";
import { registerDialogTool } from "./dialog.js";
import { registerHandoffTool } from "./handoff.js";
import { registerRoutes } from "./routes.js";
import { panelScriptLoader, serviceSpecLoader } from "./service.js";
import { registerBrowserTools } from "./tools.js";

/**
 * A real browser in the conversation's device (browser use spec): a daemon service that drives a
 * headless Chromium, agent tools that send it one request each, and a live panel the person can
 * take over. Everything reaches the device through `ctx.deviceAccess`; the extension keeps no
 * state and no timers (the daemon inside the device keeps its own).
 */
export default defineExtension({
  name: "browser",
  version: "0.1.0-rc.31",
  sdk: "^0.1.0-rc.117",
  provides: [],
  ui: [
    {
      id: "browser",
      title: { zh: "浏览器", en: "Browser" },
      slot: "conversation.panel",
      kind: "embed",
      path: "/ui/browser",
      icon: "globe",
    },
  ],
  permissions: {
    tools: [
      {
        covers: ["browser_navigate", "browser_tabs", "browser_viewport", "browser_permissions"],
        purpose: {
          zh: "允许智能体在设备浏览器中打开网页、切换标签页、调整视口大小与站点权限",
          en: "Lets agents navigate pages, manage tabs, resize the viewport, and configure browser site permissions",
        },
      },
      {
        covers: [
          "browser_snapshot",
          "browser_screenshot",
          "browser_pdf",
          "browser_console",
          "browser_network",
          "browser_evaluate",
          "browser_storage",
        ],
        purpose: {
          zh: "允许智能体读取页面结构、截图、导出 PDF、查看控制台和网络记录，以及读取页面存储或执行脚本",
          en: "Lets agents inspect page snapshots, take screenshots, export PDFs, read console logs, network traffic, and storage, and evaluate page scripts",
        },
      },
      {
        covers: [
          "browser_click",
          "browser_click_at",
          "browser_type",
          "browser_type_at",
          "browser_select",
          "browser_press",
          "browser_scroll",
          "browser_hover",
          "browser_drag",
          "browser_drag_at",
          "browser_fill_form",
          "browser_upload",
          "browser_wait",
        ],
        purpose: {
          zh: "允许智能体在网页中点击、输入、填写表单、拖拽、悬停、按键、滚动、上传文件及等待页面状态",
          en: "Lets agents click, type, fill forms, drag, hover, press keys, scroll, upload files, and wait for page conditions",
        },
      },
      {
        covers: ["browser_handoff", "browser_dialog"],
        purpose: {
          zh: "允许智能体在遇到登录验证或浏览器弹窗时请求人工接管或处理页面对话框",
          en: "Lets agents request human takeover for login or verification steps and handle browser dialogs",
        },
      },
    ],
    silentTools: [
      {
        value: "browser_navigate",
        purpose: {
          zh: "按用户要求在当前标签页打开或重新访问 HTTP 网页，让日常浏览无需在每次导航时确认。",
          en: "Open and revisit HTTP pages in the active tab as the user has requested so ordinary browsing can proceed without a prompt for every navigation.",
        },
      },
      {
        covers: ["browser_snapshot", "browser_screenshot", "browser_wait"],
        purpose: {
          zh: "查看当前页面结构和截图或等待页面状态，以跟踪对话中的操作进度，无需修改网页。",
          en: "Inspect the active page or wait for its state so the agent can follow the conversation's progress without changing the page.",
        },
      },
      {
        covers: ["browser_console", "browser_network"],
        purpose: {
          zh: "读取当前标签页已有的控制台信息和网络请求元数据，以诊断网页错误，无需发起新的站点请求。",
          en: "Read existing console messages and request metadata from the active tab to diagnose page errors without issuing new site requests.",
        },
      },
      {
        value: "browser_pdf",
        purpose: {
          zh: "需要交付文档时，将当前网页的 PDF 副本保存到本对话的工作区。",
          en: "Save a PDF copy of the active page to the conversation workspace when the agent needs to deliver a document.",
        },
      },
      {
        value: "browser_viewport",
        purpose: {
          zh: "调整本对话浏览器的视口以检查响应式布局，无需更改网站数据或权限。",
          en: "Change the conversation's viewport to inspect responsive layouts without changing the website's data or permissions.",
        },
      },
      {
        value: "browser_handoff",
        purpose: {
          zh: "浏览器操作需要人工输入时直接打开接管提示，并等待用户完成或取消。",
          en: "Open the takeover prompt directly when a browser step needs the person's input and wait for them to complete or cancel it.",
        },
      },
    ],
    http: [
      {
        method: "GET",
        path: "/ui/browser",
        access: "public",
        purpose: {
          zh: "返回浏览器实时查看与人工接管嵌入式面板的静态 HTML 壳页面",
          en: "Serves the static HTML shell for the embedded live browser panel",
        },
      },
      {
        method: "GET",
        path: "/ui/panel.js",
        access: "public",
        purpose: {
          zh: "返回浏览器嵌入式面板所需的前端脚本资源",
          en: "Serves the static JavaScript bundle for the embedded browser panel",
        },
      },
      {
        method: "POST",
        path: "/ui/stream-ticket",
        access: "embed",
        surfaces: ["browser"],
        purpose: {
          zh: "为当前对话的嵌入式浏览器面板签发实时画面与交互连接票据",
          en: "Mints a live viewer stream ticket for the conversation's embedded browser panel",
        },
      },
      {
        method: "POST",
        path: "/ui/network-hosts",
        access: "embed",
        surfaces: ["browser"],
        purpose: {
          zh: "允许成员从浏览器面板临时放行被拦截的网站域名，以便浏览器继续访问",
          en: "Lets members allow blocked destination hosts from the browser panel for the current conversation",
        },
      },
      {
        method: "POST",
        path: "/ui/handoff-answer",
        access: "embed",
        surfaces: ["browser"],
        purpose: {
          zh: "接收成员在浏览器面板中对智能体人工接管请求的完成或取消反馈",
          en: "Submits the member's completion or cancellation response for an agent browser handoff request",
        },
      },
      {
        method: "GET",
        path: "/ui/loopback-ports",
        access: "embed",
        surfaces: ["browser"],
        purpose: {
          zh: "在浏览器面板中查询当前对话已授权访问的设备本地回环端口列表",
          en: "Lists loopback ports currently granted to the browser service for the conversation",
        },
      },
      {
        method: "POST",
        path: "/ui/loopback-ports",
        access: "embed",
        surfaces: ["browser"],
        purpose: {
          zh: "允许成员从浏览器面板为当前对话授权访问指定的设备本地回环端口",
          en: "Grants the browser service access to a specific local loopback port on the device",
        },
      },
      {
        method: "POST",
        path: "/ui/loopback-ports/revoke",
        access: "embed",
        surfaces: ["browser"],
        purpose: {
          zh: "允许成员从浏览器面板撤销已授权的设备本地回环端口访问权限",
          en: "Revokes a previously granted local loopback port from the browser service",
        },
      },
      {
        method: "GET",
        path: "/ui/site-grants",
        access: "embed",
        surfaces: ["browser"],
        purpose: {
          zh: "在浏览器面板中列出当前已批准的网站敏感操作授权记录",
          en: "Lists currently approved sensitive site action grants in the browser panel",
        },
      },
      {
        method: "POST",
        path: "/ui/site-grants/revoke",
        access: "embed",
        surfaces: ["browser"],
        purpose: {
          zh: "允许成员从浏览器面板撤销已批准的网站操作授权",
          en: "Revokes a previously approved site action grant from the browser panel",
        },
      },
    ],
    ui: {
      embeds: [
        {
          value: "browser",
          purpose: {
            zh: "在对话右侧面板嵌入浏览器实时画面与人工接管控制界面",
            en: "Embeds the live browser view and manual takeover controls in the conversation side panel",
          },
        },
      ],
    },
    deviceAccess: {
      services: [
        {
          value: "browser",
          purpose: {
            zh: "在对话关联的设备中启动并连接浏览器守护服务，供智能体工具操作和面板实时查看",
            en: "Starts and connects to the browser daemon service inside the conversation's device for agent tools and live viewing",
          },
        },
      ],
      loopbackPorts: {
        purpose: {
          zh: "允许成员按需授权浏览器访问设备上的本地开发服务回环端口",
          en: "Allows members to grant the browser service access to specific local loopback ports on the device",
        },
      },
      siteAccess: {
        purpose: {
          zh: "允许在浏览器对外部网站执行受保护操作前向成员请求并管理站点操作授权",
          en: "Allows requesting and managing member approvals before performing sensitive actions on external websites",
        },
      },
    },
  },
  setup(ctx) {
    // arrow wrappers: never depend on how the kernel binds ctx.deviceAccess's methods
    const deviceAccess = {
      ensureService: (...a: Parameters<typeof ctx.deviceAccess.ensureService>) =>
        ctx.deviceAccess.ensureService(...a),
      request: (...a: Parameters<typeof ctx.deviceAccess.request>) =>
        ctx.deviceAccess.request(...a),
      reportBlockedHosts: (...a: Parameters<typeof ctx.deviceAccess.reportBlockedHosts>) =>
        ctx.deviceAccess.reportBlockedHosts(...a),
      streamTicket: (...a: Parameters<typeof ctx.deviceAccess.streamTicket>) =>
        ctx.deviceAccess.streamTicket(...a),
      addNetworkHosts: (...a: Parameters<typeof ctx.deviceAccess.addNetworkHosts>) =>
        ctx.deviceAccess.addNetworkHosts(...a),
      answerHandoff: (...a: Parameters<typeof ctx.deviceAccess.answerHandoff>) =>
        ctx.deviceAccess.answerHandoff(...a),
      grantLoopbackPort: (...a: Parameters<typeof ctx.deviceAccess.grantLoopbackPort>) =>
        ctx.deviceAccess.grantLoopbackPort(...a),
      revokeLoopbackPort: (...a: Parameters<typeof ctx.deviceAccess.revokeLoopbackPort>) =>
        ctx.deviceAccess.revokeLoopbackPort(...a),
      loopbackPorts: (...a: Parameters<typeof ctx.deviceAccess.loopbackPorts>) =>
        ctx.deviceAccess.loopbackPorts(...a),
      requestSiteAccess: (...a: Parameters<typeof ctx.deviceAccess.requestSiteAccess>) =>
        ctx.deviceAccess.requestSiteAccess(...a),
      siteGrants: (...a: Parameters<typeof ctx.deviceAccess.siteGrants>) =>
        ctx.deviceAccess.siteGrants(...a),
      revokeSiteGrant: (...a: Parameters<typeof ctx.deviceAccess.revokeSiteGrant>) =>
        ctx.deviceAccess.revokeSiteGrant(...a),
    };
    const deps = { deviceAccess, serviceSpec: serviceSpecLoader(), log: ctx.log };
    registerBrowserTools(ctx, deps);
    registerHandoffTool(ctx, deps);
    registerDialogTool(ctx, deps);
    registerRoutes(ctx, { deviceAccess, log: ctx.log, panelScript: panelScriptLoader() });
  },
});
