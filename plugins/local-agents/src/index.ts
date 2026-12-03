import { defineExtension } from "@capybara-hq/plugin-sdk";
import { SERVICE } from "./service.js";

/**
 * Coding agents installed on the person's own computer (Claude Code, Codex, Antigravity) as
 * conversation targets. The agents run behind a host service (`agents`) on the person's device;
 * this extension reaches it through `ctx.deviceAccess` and keeps no process state of its own.
 * The `conversation-target@1` provider, the page and the tables come with the following tasks.
 */
export default defineExtension({
  name: "local-agents",
  version: "0.1.0-rc.0",
  sdk: "^0.1.0-rc.100",
  provides: [],
  permissions: {
    deviceAccess: { services: [SERVICE], hostServices: [SERVICE] },
  },
  setup() {},
});
