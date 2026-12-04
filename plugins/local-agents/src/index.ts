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
  version: "0.1.0-rc.1",
  sdk: "^0.1.0-rc.102",
  // the literal: the plugin check reads it to allow ctx.conversations for a target provider
  provides: ["conversation-target@1"],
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
    client: true,
    ui: { components: [PAGE] },
    deviceAccess: {
      services: [SERVICE],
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
  migrations: "../migrations",
  setup(ctx) {
    const store = pgStore(ctx.db);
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
