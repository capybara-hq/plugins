import {
  CHANNEL_EXTENSION_POINT,
  DIRECTORY_EXTENSION_POINT,
  defineExtension,
  IDENTITY_SOURCE_EXTENSION_POINT,
  LARK_SOCKET_PROFILE,
} from "@capybara-hq/plugin-sdk";
import { createLarkChannel, LarkConnection } from "./channel.js";
import { apiBaseOf, LarkDeployment, LarkPlatform, loginAppOf } from "./config.js";
import { createLarkDirectory } from "./directory.js";
import { createLarkIdentitySource, LARK_TENANT } from "./identity.js";

export { createLarkChannel, LarkConnection, MIN_EDIT_INTERVAL_MS } from "./channel.js";
export { LarkDeployment, LarkDirectory } from "./config.js";
export { createLarkDirectory } from "./directory.js";
export { createLarkIdentitySource } from "./identity.js";

/** Lark sign-in, directory and channel share app-scoped open IDs. */
export default defineExtension({
  name: "lark",
  version: "0.1.0-rc.26",
  sdk: "^0.1.0-rc.138",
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
    channelCredentials: [
      ...(
        [
          "channel.verify",
          "channel.connect",
          "channel.webhook",
          "channel.send",
          "channel.update",
          "channel.sendFile",
        ] as const
      ).map((operation) => ({
        scheme: "lark-tenant" as const,
        operation,
        purpose: {
          en: "Use the bot app to verify its tenant, read members and deliver messages and files.",
          zh: "使用机器人应用核对租户、读取成员并发送消息与文件。",
        },
      })),
      ...(["channel.verify", "channel.connect"] as const).map((operation) => ({
        scheme: "lark-login-tenant" as const,
        operation,
        purpose: {
          en: "Check whether the login app and bot belong to the same tenant.",
          zh: "核对登录应用和机器人是否属于同一租户。",
        },
      })),
      {
        scheme: "lark-event",
        operation: "channel.webhook",
        purpose: {
          en: "Authenticate and decrypt Lark events in the gateway.",
          zh: "在网关验证并解密 Lark 事件。",
        },
      },
      {
        scheme: "lark-socket",
        operation: "channel.connect",
        profile: LARK_SOCKET_PROFILE,
        purpose: {
          en: "Let the gateway discover and maintain the reviewed Lark long connection and deliver sanitized events.",
          zh: "由网关发现并维护经审核的 Lark 长连接，传递脱敏事件。",
        },
      },
    ],
    identityPolicy: {
      label: { en: "Lark", zh: "Lark" },
      tenant: LARK_TENANT,
      authorizeUrl: "https://accounts.larksuite.com/open-apis/authen/v1/authorize",
      tokenUrl: "https://open.larksuite.com/open-apis/authen/v2/oauth/token",
      clientIdField: "appId",
      clientSecretField: "appSecret",
      body: "json",
      pkce: true,
      publicFields: [],
      purpose: {
        en: "Exchange the sign-in code and verify the Lark user profile.",
        zh: "交换登录授权码并验证 Lark 用户资料。",
      },
      verification: {
        kind: "lark-profile",
        profileUrl: "https://open.larksuite.com/open-apis/authen/v1/user_info",
        envelope: "data",
        requiredClaims: ["open_id", "tenant_key"],
        tenantTokenUrl: "https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal",
        tenantQueryUrl: "https://open.larksuite.com/open-apis/tenant/v2/tenant/query",
        purpose: {
          en: "Confirm the user belongs to the sign-in app's tenant.",
          zh: "确认用户属于登录应用所在租户。",
        },
      },
      mapping: {
        subject: "open_id",
        tenant: { kind: "claim", field: "tenant_key" },
        email: "email",
        displayName: "name",
        avatarUrl: "avatar_url",
      },
    },
  },
  channelConnectionSchema: LarkConnection,
  config: { deployment: LarkDeployment },
  setup(ctx) {
    // only the platform-only fields are read here; `directory` arrives per call as the org's effective config
    const dep = LarkPlatform.parse(ctx.config ?? {});
    const apiUrl = apiBaseOf(dep);

    // Test contexts may omit `secrets`; an in-process kernel has no config references to claim.
    const configReference = ctx.secrets?.configReference;
    // Isolated setup receives public fields only. Fail closed even if the
    // projection regresses, before constructing a plaintext directory client.
    if (configReference && dep.appSecret !== undefined)
      throw new Error("Unexpected isolated login secret");
    const loginApp = configReference ? undefined : loginAppOf(dep);
    ctx.provide(
      CHANNEL_EXTENSION_POINT,
      createLarkChannel({
        apiUrl,
        fetch: ctx.net.fetch,
        log: ctx.log,
        get kv() {
          return ctx.kv;
        },
        ...(dep.appId && { loginAppId: dep.appId }),
      }),
    );
    ctx.provide(
      IDENTITY_SOURCE_EXTENSION_POINT,
      createLarkIdentitySource(ctx.net.fetch, ctx.net.exchangeIdentity?.bind(ctx.net)),
    );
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
