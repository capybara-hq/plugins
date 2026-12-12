import {
  defineExtension,
  WEB_FETCH_EXTENSION_POINT,
  WEB_SEARCH_EXTENSION_POINT,
} from "@capybara-hq/plugin-sdk";
import { JinaDeployment } from "./config.js";
import { createJinaReader } from "./reader.js";
import { createJinaSearch } from "./search.js";

export { JinaDeployment } from "./config.js";

/** Jina web provider: `web-search@1` through `s.jina.ai` and `web-fetch@1` through `r.jina.ai`. */
export default defineExtension({
  name: "jina",
  version: "0.1.0-rc.16",
  sdk: "^0.1.0-rc.121",
  // These web provider contracts currently require server full access.
  provides: [
    {
      value: WEB_SEARCH_EXTENSION_POINT,
      purpose: {
        zh: "把智能体的搜索词交给 Jina，并返回网页链接和摘要。",
        en: "Send agents’ search queries to Jina and return matching web links and snippets.",
      },
    },
    {
      value: WEB_FETCH_EXTENSION_POINT,
      purpose: {
        zh: "把智能体请求的网页地址交给 Jina，并返回可读的 Markdown 正文。",
        en: "Send page URLs requested by agents to Jina and return readable page content as Markdown.",
      },
    },
  ],
  permissions: {
    // In isolation the kernel attaches the API key as a Bearer token: to GET requests under the
    // search URL, and to POST requests under the reader URL; the child never reads the key.
    credentialPlacements: [
      {
        id: "search", // JINA_SEARCH_PLACEMENT; a literal, so `capybara-plugin check` reads it
        operation: "web-search.search",
        scheme: "bearer",
        field: "apiKey",
        destination: { kind: "config-url", field: "searchUrl" },
        pathPrefix: "/",
        method: "GET",
        placement: { kind: "bearer" },
        purpose: {
          zh: "隔离运行时由平台在搜索请求上附加 Jina API 密钥，插件本身读不到密钥。",
          en: "In isolation, the platform attaches the Jina API key to search requests; the plugin never reads the key.",
        },
      },
      {
        id: "reader", // JINA_READER_PLACEMENT; a literal, so `capybara-plugin check` reads it
        operation: "web-fetch.fetch",
        scheme: "bearer",
        field: "apiKey",
        destination: { kind: "config-url", field: "readerUrl" },
        pathPrefix: "/",
        method: "POST",
        placement: { kind: "bearer" },
        purpose: {
          zh: "隔离运行时由平台在网页读取请求上附加 Jina API 密钥，插件本身读不到密钥。",
          en: "In isolation, the platform attaches the Jina API key to page reading requests; the plugin never reads the key.",
        },
      },
    ],
    net: {
      privateEndpoints: [
        {
          alias: "web-gateway",
          purpose: {
            zh: "在平台把搜索或读取接口地址配置为内网代理时，经运维方配置的 web-gateway 端点别名访问它。",
            en: "Reach the search and reader APIs through the operator's web-gateway alias when the platform points them at an internal proxy.",
          },
        },
      ],
    },
    network: [
      {
        value: "s.jina.ai",
        purpose: {
          zh: "连接 Jina 默认搜索接口，获取与搜索词匹配的网页链接和摘要。",
          en: "Connect to Jina’s default search API to retrieve matching links and snippets.",
        },
      },
      {
        value: "r.jina.ai",
        purpose: {
          zh: "连接 Jina 默认网页读取接口，将网页内容转换为 Markdown。",
          en: "Connect to Jina’s default reader API to convert web page content to Markdown.",
        },
      },
    ],
  },
  config: { deployment: JinaDeployment },
  setup(ctx) {
    const env = { net: ctx.net, platform: () => ctx.config, secrets: ctx.secrets };
    ctx.provide(WEB_SEARCH_EXTENSION_POINT, createJinaSearch(env));
    ctx.provide(WEB_FETCH_EXTENSION_POINT, createJinaReader(env));
  },
});
