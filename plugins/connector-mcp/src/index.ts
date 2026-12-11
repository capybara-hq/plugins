import { CONNECTOR_EXTENSION_POINT, defineExtension } from "@capybara-hq/plugin-sdk";
import { createMcpConnector } from "./session.js";

/**
 * MCP connector: connects a remote MCP server (Streamable HTTP) as a connector. The kernel
 * snapshots the tool list into `connector_tools`; every call opens a session and closes it after
 * use; the kernel injects auth before every request (static credentials or OAuth). Every request
 * goes through `ctx.net.fetch` with the session's org, so the kernel's network rules decide which
 * endpoints are reachable. No deployment config, no in-process state.
 */
export default defineExtension({
  name: "connector-mcp",
  version: "0.1.0-rc.18",
  sdk: "^0.1.0-rc.102",
  // The connector contract currently requires server full access.
  provides: [
    {
      value: CONNECTOR_EXTENSION_POINT,
      purpose: {
        zh: "连接组织配置的 MCP 服务，读取工具和资源清单，用该连接的凭据执行智能体请求的工具。",
        en: "Connect to the organization’s configured MCP server to discover tools and resources and run the tools agents request using the connection’s credentials.",
      },
    },
  ],
  permissions: {
    personalCredentials: {
      purpose: {
        zh: "连接器模板可使用成员个人凭据：以当前成员已关联的凭据调用其选择的外部服务",
        en: "Lets connector templates use personal credentials: calls the external service with the acting member's own linked credential",
      },
    },
  },
  setup(ctx) {
    ctx.provide(
      CONNECTOR_EXTENSION_POINT,
      createMcpConnector({
        log: ctx.log,
        fetch: (url, init, opts) => ctx.net.fetch(url, init, opts),
      }),
    );
  },
});
