import { defineClientExtension, defineComponent } from "@capybara-hq/plugin-client";
import { AgentsPage } from "./client/page.js";

/**
 * The browser side of the local-agents plugin: the page where a person adds Claude Code, Codex and
 * Antigravity per personal device, sets their defaults and sees their usage (`org.page` "agents").
 * The server half is `page.ts`.
 */
export default defineClientExtension({
  name: "local-agents",
  components: { agents: defineComponent("org.page", AgentsPage) },
});
