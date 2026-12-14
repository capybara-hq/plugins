import { defineExtension, type UiRenderArgs } from "@capybara-hq/plugin-sdk";
import type { HudData } from "./shared.js";

/**
 * The data of the run HUD: what the kernel knows when it renders the view (the viewer's role in
 * the org and the render time). The live run state, tool and approval counts come from the page
 * itself (`useRunState`, client events), so the server stays this small.
 */
export function hudData(args: UiRenderArgs, now: Date = new Date()): HudData {
  return {
    operator: "role" in args ? args.role : "superAdmin",
    uplink: now.toISOString(),
  };
}

/**
 * The cyberpunk theme's client side (UI customization L1-L3): a run-state HUD in the
 * conversation properties panel, scanlines and a boot screen over the workspace, a glitch
 * wordmark for the sidebar brand and a hero for the new conversation. The browser code is
 * `src/client.tsx`, the decoration `client/styles/cyberpunk.css`; both scope themselves to the
 * theme `theme-cyberpunk/cyberpunk`.
 */
export default defineExtension({
  name: "theme-cyberpunk",
  version: "0.1.0-rc.24",
  sdk: "^0.1.0-rc.130",
  provides: [],
  ui: [
    {
      id: "run-hud",
      title: { zh: "运行 HUD", en: "Run HUD" },
      slot: "conversation.properties.section",
      after: "context",
      kind: "component",
      icon: "chart",
    },
    {
      id: "scanlines",
      title: { zh: "扫描线", en: "Scanlines" },
      slot: "shell.overlay",
      kind: "component",
    },
    {
      id: "boot",
      title: { zh: "启动画面", en: "Boot screen" },
      slot: "shell.overlay",
      kind: "component",
    },
    {
      id: "brand",
      title: { zh: "故障风字标", en: "Glitch wordmark" },
      slot: "shell.brand",
      kind: "component",
    },
    {
      id: "hero",
      title: { zh: "赛博朋克欢迎区", en: "Cyberpunk hero" },
      slot: "conversation.empty",
      kind: "component",
    },
  ],
  permissions: {
    client: {
      purpose: {
        zh: "在浏览器中加载赛博朋克主题的界面组件、视觉样式与可选合成音效",
        en: "Loads the cyberpunk theme's browser components, visual styles, and optional synthesized sound effects",
      },
    },
    ui: {
      components: [
        {
          value: "run-hud",
          purpose: {
            zh: "在对话属性面板中显示当前智能体运行状态、工具调用与审批计数",
            en: "Displays live agent run state, tool calls, and approval counts in the conversation properties panel",
          },
        },
        {
          value: "scanlines",
          purpose: {
            zh: "在启用赛博朋克主题时于工作区叠加扫描线视觉效果",
            en: "Renders the scanline visual overlay over the workspace while the cyberpunk theme is active",
          },
        },
        {
          value: "boot",
          purpose: {
            zh: "在启用赛博朋克主题时显示赛博朋克风格启动画面浮层",
            en: "Displays the cyberpunk boot screen overlay while the cyberpunk theme is active",
          },
        },
        {
          value: "brand",
          purpose: {
            zh: "在侧边栏品牌位置渲染赛博朋克故障风字标",
            en: "Renders the cyberpunk glitch wordmark in the sidebar brand slot",
          },
        },
        {
          value: "hero",
          purpose: {
            zh: "在空白对话页渲染赛博朋克风格欢迎区",
            en: "Renders the cyberpunk welcome hero on the empty conversation screen",
          },
        },
      ],
    },
  },
  setup(ctx) {
    ctx.ui.view("run-hud", async (args) => ({ blocks: [], data: { ...hudData(args) } }));
  },
});
