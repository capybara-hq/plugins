import { CONNECTOR_EXTENSION_POINT, defineExtension } from "@capybara-hq/plugin-sdk";
import { createOpenApiConnector } from "./connector.js";

/**
 * OpenAPI connector: connects an HTTP API described by OpenAPI 3.0 / 3.1 as a connector, one tool
 * per operation. The document is read per use (specText, or specUrl fetched without credentials)
 * and never cached in process; the kernel injects auth before every request. Every request goes
 * through `ctx.net.fetch` with the org it serves, so the kernel's network rules decide which hosts
 * are reachable. No deployment config.
 */
export default defineExtension({
  name: "connector-openapi",
  version: "0.1.0-rc.18",
  sdk: "^0.1.0-rc.118",
  provides: [
    {
      value: CONNECTOR_EXTENSION_POINT,
      purpose: {
        zh: "为平台提供 OpenAPI 连接器，解析 OpenAPI 3.0/3.1 文档并将外部 HTTP 接口转为智能体可调用的工具",
        en: "Provides the OpenAPI connector so the platform can parse OpenAPI 3.0/3.1 specs and expose external HTTP API operations as tools for agents",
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
      createOpenApiConnector({
        log: ctx.log,
        fetch: (url, init, opts) => ctx.net.fetch(url, init, opts),
      }),
    );
  },
});
