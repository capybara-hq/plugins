import {
  CHANNEL_EXTENSION_POINT,
  DIRECTORY_EXTENSION_POINT,
  defineExtension,
  IDENTITY_SOURCE_EXTENSION_POINT,
} from "@capybara-hq/plugin-sdk";
import { createLarkChannel } from "./channel.js";
import { apiBaseOf, LarkDeployment, LarkPlatform, loginAppOf } from "./config.js";
import { createLarkDirectory } from "./directory.js";
import { createLarkIdentitySource } from "./identity.js";

export { createLarkChannel, LarkConnection, MIN_EDIT_INTERVAL_MS } from "./channel.js";
export { LarkDeployment, LarkDirectory } from "./config.js";
export { createLarkDirectory } from "./directory.js";
export { createLarkIdentitySource } from "./identity.js";

/**
 * Lark（飞书国际版）插件：三种能力共用一个身份键（`identities.source` = `lark:<tenant_key>`，`external_id` = 用户
 * `open_id`）。**`open_id` 按应用区分**，所以登录、机器人、通讯录必须用同一个 Lark 自建应用；插件在校验渠道连接与
 * 同步通讯录时，发现同一租户用了与部署级登录不同的应用就报错。
 * - `channel@1`（机器人）：经 Lark 长连接（官方 SDK 的 `WSClient`，无需公网回调地址）收消息事件与卡片回调，
 *   经 OpenAPI 发消息，所有消息与审批 / 提问 / 连接 / 绑定卡片都渲染为交互卡片（JSON 2.0）。凭据按渠道连接配置传入。
 *   Webhook inbound mode (event and card callback Request URLs, decrypted / verified with the
 *   connection's `encryptKey` or `verificationToken`) is the alternative to the long connection.
 * - `identity-source@1`（网页登录，OAuth 授权码 + PKCE）：部署级 `appId` / `appSecret`，enabled in the extension page's Sign-in section (or `login-sources.update`).
 * - `directory@1`（通讯录，按部门遍历）：the overridable `directory.appId` / `directory.appSecret`.
 * 凭据都由内核按配置传入，故不需要 `secrets` 权限。
 *
 * `permissions.network` 只展示：OpenAPI、取 token、OAuth 换 token、用户信息与长连接接入点都在 `open.larksuite.com`；
 * 网页授权页在 `accounts.larksuite.com`（浏览器跳转过去，服务端不请求它）。长连接的 WebSocket 地址由接入点在连接时
 * 下发（文档没有写明固定主机），清单不支持通配，故不列出。
 */
export default defineExtension({
  name: "lark",
  version: "0.1.0-rc.25",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: CHANNEL_EXTENSION_POINT,
      purpose: {
        zh: "让 Lark 用户在私聊和群组中与平台智能体对话，并接收回复、卡片和附件。",
        en: "Lets Lark users talk to platform agents in private chats and groups and receive replies, cards, and attachments.",
      },
    },
    {
      value: IDENTITY_SOURCE_EXTENSION_POINT,
      purpose: {
        zh: "让成员使用 Lark 账号登录平台，并核对账号来自已配置的 Lark 租户。",
        en: "Lets members sign in to the platform with a Lark account and verifies that it belongs to the configured Lark tenant.",
      },
    },
    {
      value: DIRECTORY_EXTENSION_POINT,
      purpose: {
        zh: "从 Lark 同步部门和成员资料，使平台能够识别发消息和登录的成员。",
        en: "Syncs departments and member profiles from Lark so the platform can recognize people who send messages or sign in.",
      },
    },
  ],
  permissions: {
    // In isolation the kernel exchanges an app's credentials for a tenant_access_token and attaches it
    // as a Bearer token to GET requests under the platform-only open platform URL; the child never
    // reads an app secret or a tenant token.
    credentialPlacements: [
      {
        id: "directory",
        operation: "directory.listMembers",
        scheme: "credential-exchange",
        destination: { kind: "config-url", field: "apiUrl" },
        pathPrefix: "/open-apis/",
        method: "GET",
        placement: { kind: "bearer" },
        exchange: {
          destination: { kind: "config-url", field: "apiUrl" },
          path: "/open-apis/auth/v3/tenant_access_token/internal",
          fields: [
            { name: "app_id", configField: "directory.appId" },
            { name: "app_secret", configField: "directory.appSecret" },
          ],
          tokenPath: ["tenant_access_token"],
          expiresInPath: ["expire"],
          successCodePath: ["code"],
        },
        purpose: {
          zh: "隔离运行时由平台用通讯录应用的凭据换取租户令牌，并附加到读取企业信息、部门和成员的请求上，插件本身读不到应用密钥。",
          en: "In isolation, the platform exchanges the directory app's credentials for a tenant token and attaches it to tenant, department and member reads; the plugin never reads the app secret.",
        },
      },
      {
        id: "login-app",
        platformCredential: true,
        operation: "directory.listMembers",
        scheme: "credential-exchange",
        destination: { kind: "config-url", field: "apiUrl" },
        pathPrefix: "/open-apis/tenant/v2/tenant/query",
        method: "GET",
        placement: { kind: "bearer" },
        exchange: {
          destination: { kind: "config-url", field: "apiUrl" },
          path: "/open-apis/auth/v3/tenant_access_token/internal",
          fields: [
            { name: "app_id", configField: "appId" },
            { name: "app_secret", configField: "appSecret" },
          ],
          tokenPath: ["tenant_access_token"],
          expiresInPath: ["expire"],
          successCodePath: ["code"],
        },
        purpose: {
          zh: "隔离运行时由平台用登录应用的凭据换取租户令牌，只用于查询登录应用所属租户，核对通讯录与登录使用同一个应用。",
          en: "In isolation, the platform exchanges the sign-in app's credentials for a tenant token only to read its tenant, checking that the directory and sign-in use the same app.",
        },
      },
    ],
    network: [
      {
        value: "open.larksuite.com",
        purpose: {
          zh: "请求 Lark 开放接口以发送消息和附件、查询成员、验证登录身份并取得长连接地址。",
          en: "Calls Lark Open APIs to send messages and attachments, look up members, verify sign-in identities, and discover the long-connection endpoint.",
        },
      },
      {
        value: "accounts.larksuite.com",
        purpose: {
          zh: "把登录平台的成员引导到 Lark 的授权页面，让他们同意使用 Lark 账号登录。",
          en: "Directs members to Lark's authorization page to approve signing in to the platform with their Lark account.",
        },
      },
    ],
    kv: {
      purpose: {
        zh: "在平台副本之间共享机器人的 Lark 用户标识，以便处理 Webhook 消息并识别机器人自己的消息。",
        en: "Shares the bot's Lark user ID across platform replicas to handle webhook messages and identify the bot's own messages.",
      },
    },
    fullAccess: {
      rawEgress: {
        purpose: {
          zh: "打开 Lark 长连接所需的 WebSocket，持续接收聊天事件和卡片点击并向 Lark 确认处理结果。",
          en: "Opens the WebSocket required by Lark long connections to receive chat events and card clicks and acknowledge their handling.",
        },
      },
    },
  },
  config: { deployment: LarkDeployment },
  setup(ctx) {
    // only the platform-only fields are read here; `directory` arrives per call as the org's effective config
    const dep = LarkPlatform.parse(ctx.config ?? {});
    const apiUrl = apiBaseOf(dep);
    const loginApp = loginAppOf(dep);
    // Test contexts may omit `secrets`; an in-process kernel has no config references to claim.
    const configReference = ctx.secrets?.configReference;
    ctx.provide(
      CHANNEL_EXTENSION_POINT,
      createLarkChannel({
        apiUrl,
        fetch: ctx.net.fetch,
        log: ctx.log,
        get kv() {
          return ctx.kv;
        },
        ...(loginApp && { loginApp }),
      }),
    );
    ctx.provide(IDENTITY_SOURCE_EXTENSION_POINT, createLarkIdentitySource(ctx.net.fetch));
    ctx.provide(
      DIRECTORY_EXTENSION_POINT,
      createLarkDirectory({
        apiUrl,
        fetch: ctx.net.fetch,
        ...(loginApp && { loginApp }),
        ...(dep.appId !== undefined && { loginAppId: dep.appId }),
        ...(configReference !== undefined && {
          configReference: (id: string) => configReference.call(ctx.secrets, id),
        }),
      }),
    );
  },
});
