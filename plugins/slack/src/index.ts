import {
  CHANNEL_EXTENSION_POINT,
  DIRECTORY_EXTENSION_POINT,
  defineExtension,
  IDENTITY_SOURCE_EXTENSION_POINT,
  SLACK_SOCKET_PROFILE,
} from "@capybara-hq/plugin-sdk";
import { createSlackChannel, SlackConnection } from "./channel.js";
import { SlackDeployment, SlackPlatform } from "./config.js";
import { createSlackDirectory } from "./directory.js";
import { createSlackIdentitySource } from "./identity.js";
import { appTokenCheck, botScopesCheck, botTokenCheck } from "./setup-checks.js";

export { createSlackChannel, MIN_EDIT_INTERVAL_MS, SlackConnection } from "./channel.js";
export { SlackDeployment, SlackDirectory } from "./config.js";
export { createSlackDirectory } from "./directory.js";
export { createSlackIdentitySource } from "./identity.js";
export {
  appTokenCheck,
  botScopesCheck,
  botTokenCheck,
  REQUIRED_BOT_SCOPES,
} from "./setup-checks.js";

/** Socket discovery, connection credentials, webhook verification and signed uploads
 * stay with the host. The directory and login providers have separate grants. */
export default defineExtension({
  name: "slack",
  version: "0.1.0-rc.27",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: CHANNEL_EXTENSION_POINT,
      purpose: {
        zh: "让 Slack 成员在私信和频道话题里与平台智能体对话，并接收回复、按钮和附件。",
        en: "Lets Slack members talk to platform agents in direct messages and channel threads and receive replies, buttons, and attachments.",
      },
    },
    {
      value: IDENTITY_SOURCE_EXTENSION_POINT,
      purpose: {
        zh: "让成员使用 Slack 账号登录平台，并验证他们所属的 Slack 工作区。",
        en: "Lets members sign in to the platform with Slack and verifies their Slack workspace.",
      },
    },
    {
      value: DIRECTORY_EXTENSION_POINT,
      purpose: {
        zh: "同步 Slack 工作区成员的身份和资料，让平台识别发消息和登录的成员。",
        en: "Syncs Slack workspace identities and profiles so the platform can recognize members who send messages or sign in.",
      },
    },
  ],
  channelConnectionSchema: SlackConnection,
  permissions: {
    channelCredentials: [
      {
        scheme: "slack-bot",
        operation: "channel.verify",
        purpose: { en: "Verify the workspace bot.", zh: "验证工作区机器人。" },
      },
      ...(["channel.connect", "channel.webhook"] as const).map((operation) => ({
        scheme: "slack-bot" as const,
        operation,
        purpose: {
          en: "Identify speakers, check command DMs and publicly echo command arguments in the conversation.",
          zh: "识别发言者、核对命令私聊并在会话中公开回显命令参数。",
        },
      })),
      {
        scheme: "slack-socket",
        operation: "channel.connect",
        profile: SLACK_SOCKET_PROFILE,
        purpose: {
          en: "Open Socket Mode to receive and acknowledge events.",
          zh: "通过 Socket Mode 接收并确认事件。",
        },
      },
      {
        scheme: "slack-signature",
        operation: "channel.webhook",
        purpose: {
          en: "Verify Slack request signatures before dispatch.",
          zh: "派发前验证 Slack 请求签名。",
        },
      },
      {
        scheme: "slack-bot",
        operation: "channel.send",
        purpose: { en: "Post replies to the conversation.", zh: "向会话发送回复。" },
      },
      {
        scheme: "slack-bot",
        operation: "channel.update",
        purpose: { en: "Edit bot messages.", zh: "编辑机器人消息。" },
      },
      {
        scheme: "slack-bot",
        operation: "channel.sendFile",
        purpose: { en: "Upload and share attachments.", zh: "上传和分享附件。" },
      },
      {
        scheme: "slack-bot",
        operation: "channel.setup.bot-token",
        purpose: { en: "Check the workspace bot token.", zh: "检查工作区机器人令牌。" },
      },
      {
        scheme: "slack-bot",
        operation: "channel.setup.bot-scopes",
        purpose: { en: "Check the granted Slack scopes.", zh: "检查授予的 Slack 权限。" },
      },
      {
        scheme: "slack-app-probe",
        operation: "channel.setup.app-token",
        purpose: {
          en: "Check Socket Mode without opening a socket.",
          zh: "不建立连接，仅检查 Socket Mode。",
        },
      },
    ],
    // Isolated sign-in: the kernel exchanges the code with the client secret at Slack and verifies
    // the ID token against Slack's JWKS; the team and user come from Slack's namespaced claims.
    identityPolicy: {
      label: { zh: "Slack", en: "Slack" },
      tenant: {
        label: { zh: "Slack 工作区 ID", en: "Slack workspace ID" },
        help: {
          zh: "以 T 开头的工作区 ID：在 Slack 里点工作区名称 →「设置」→「关于此工作区」可以看到，也出现在网页版 Slack 的地址里（app.slack.com/client/T…）。",
          // The reviewed policy caps each help text at 160 characters.
          en: "The workspace ID starting with T: in Slack, workspace name → Settings → About this workspace, or the web app's address (app.slack.com/client/T…).",
        },
        pattern: "^T[A-Z0-9]+$",
        placeholder: "T0123ABCD",
      },
      authorizeUrl: "https://slack.com/openid/connect/authorize",
      authorizeParams: { scope: "openid email profile" },
      tokenUrl: "https://slack.com/api/openid.connect.token",
      body: "form",
      clientIdField: "clientId",
      clientSecretField: "clientSecret",
      publicFields: [],
      // Slack's OpenID Connect flow documents no PKCE (see identity.ts).
      pkce: false,
      purpose: {
        zh: "由平台用客户端密钥向 Slack 换取并验证登录身份令牌，插件只拿到验证后的工作区、成员标识与资料。",
        en: "The platform exchanges the sign-in code with the client secret and verifies Slack's ID token; the plugin only receives the verified workspace, member ID and profile.",
      },
      verification: {
        kind: "oidc",
        issuers: ["https://slack.com"],
        jwksUrl: "https://slack.com/openid/connect/keys",
        algorithms: ["RS256"],
        requiredClaims: ["https://slack.com/team_id", "https://slack.com/user_id"],
      },
      mapping: {
        subject: "https://slack.com/user_id",
        tenant: { kind: "claim", field: "https://slack.com/team_id" },
        email: "email",
        emailVerified: "email_verified",
        displayName: "name",
        avatarUrl: "picture",
      },
    },
    // In isolation the kernel attaches the directory bot token as a Bearer token to POST requests
    // under the platform-only Web API root; the child never reads the token.
    credentialPlacements: [
      {
        id: "directory",
        operation: "directory.listMembers",
        scheme: "bearer",
        field: "directory.botToken",
        destination: { kind: "config-url", field: "apiUrl" },
        pathPrefix: "/",
        method: "POST",
        placement: { kind: "bearer" },
        purpose: {
          zh: "隔离运行时由平台在通讯录同步请求（auth.test、users.list）上附加机器人令牌，插件本身读不到令牌。",
          en: "In isolation, the platform attaches the bot token to directory sync requests (auth.test, users.list); the plugin never reads the token.",
        },
      },
    ],
    network: [
      {
        value: "slack.com",
        purpose: {
          zh: "调用 Slack Web API 发送回复、查询工作区成员、验证凭据并核验 Slack 登录。",
          en: "Calls the Slack Web API to send replies, look up workspace members, check credentials, and verify Slack sign-ins.",
        },
      },
      {
        value: "wss-primary.slack.com",
        purpose: {
          zh: "通过 Slack Socket Mode 接收消息、斜杠命令和按钮点击，并确认处理结果。",
          en: "Receives messages, slash commands, and button clicks over Slack Socket Mode and acknowledges their handling.",
        },
      },
      {
        value: "files.slack.com",
        purpose: {
          zh: "将用户要发送的文件内容上传到 Slack 为该文件签发的上传地址。",
          en: "Uploads file content to the upload URL Slack issues for the file being sent.",
        },
      },
    ],
    setupChecks: [
      {
        value: "bot-token",
        purpose: {
          zh: "让配置连接的管理员验证 Slack 是否接受机器人令牌。",
          en: "Lets the administrator configuring the connection verify that Slack accepts the bot token.",
        },
      },
      {
        value: "bot-scopes",
        purpose: {
          zh: "让管理员检查机器人令牌是否拥有发消息、读取成员资料和上传文件所需的权限。",
          en: "Lets administrators check that the bot token has the scopes needed to send messages, read member profiles, and upload files.",
        },
      },
      {
        value: "app-token",
        purpose: {
          zh: "让管理员验证 Slack 是否接受用于建立 Socket Mode 连接的应用令牌。",
          en: "Lets administrators verify that Slack accepts the app token used to open a Socket Mode connection.",
        },
      },
    ],
    kv: {
      purpose: {
        zh: "缓存 Slack 成员资料，使平台副本可以显示发言者并减少重复查询。",
        en: "Caches Slack member profiles so platform replicas can identify speakers without repeated lookups.",
      },
    },
  },
  config: { deployment: SlackDeployment },
  setup(ctx) {
    const { apiUrl } = SlackPlatform.parse(ctx.config ?? {});
    ctx.provide(
      CHANNEL_EXTENSION_POINT,
      createSlackChannel({
        log: ctx.log,
        get kv() {
          return ctx.kv;
        },
      }),
    );
    // Only an isolated revision's ctx.net can redeem a kernel identity exchange.
    const exchangeIdentity = ctx.net?.exchangeIdentity;
    ctx.provide(
      IDENTITY_SOURCE_EXTENSION_POINT,
      createSlackIdentitySource(
        ctx.net.fetch,
        exchangeIdentity === undefined ? undefined : (ref) => exchangeIdentity.call(ctx.net, ref),
      ),
    );
    // Test contexts may omit `secrets`; an in-process kernel has no config references to claim.
    const configReference = ctx.secrets?.configReference;
    ctx.provide(
      DIRECTORY_EXTENSION_POINT,
      createSlackDirectory({
        apiUrl,
        fetch: ctx.net.fetch,
        ...(configReference !== undefined && {
          configReference: (id: string) => configReference.call(ctx.secrets, id),
        }),
      }),
    );
    ctx.setup.check("bot-token", botTokenCheck());
    ctx.setup.check("bot-scopes", botScopesCheck());
    ctx.setup.check("app-token", appTokenCheck());
  },
});
