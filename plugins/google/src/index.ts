import {
  defineExtension,
  type ExtensionNet,
  IDENTITY_SOURCE_EXTENSION_POINT,
} from "@capybara-hq/plugin-sdk";
import { GoogleDeployment } from "./config.js";
import { createGoogleIdentitySource } from "./identity.js";
import { clientCheck, discoveryCheck } from "./setup-checks.js";

export {
  CONSUMER_TENANT,
  emailIsAuthoritative,
  hostedDomainGate,
  toExternalIdentity,
} from "./claims.js";
export {
  GOOGLE_ENDPOINTS,
  GoogleDeployment,
  type GoogleEndpoints,
  type GoogleLoginConfig,
  loginConfig,
} from "./config.js";
export { createGoogleIdentitySource, GOOGLE_OIDC_SCOPES } from "./identity.js";
export { clientCheck, discoveryCheck } from "./setup-checks.js";

// The manifest identity at the top level, where `capybara-plugin sync-versions` finds its version.
// capybara:allow-module-state read-only manifest constants, never mutated
const MANIFEST = Object.freeze({
  name: "google",
  version: "0.1.0-rc.6",
  sdk: "^0.1.0-rc.102",
} as const);

/**
 * Sign in with Google (`identity-source@1`). Deployment config only (the login page runs before
 * any org is known): the Web OAuth client, the allowed Workspace domains and whether consumer
 * accounts may sign in. Login is offered once the super admin turns it on in the extension page's
 * Sign-in section (or `login-sources.update`). Two read-only setup checks verify Google's endpoints and the client. No
 * state, kv, hooks, tools, UI or migrations.
 */
export default defineExtension({
  ...MANIFEST,
  // The identity source contract currently requires server full access.
  provides: [
    {
      value: IDENTITY_SOURCE_EXTENSION_POINT,
      purpose: {
        zh: "让用户通过 Google 登录平台，用验证过的账号标识、邮箱和域名识别登录用户。",
        en: "Let people sign in to the platform with Google using their verified account ID, email address, and domain.",
      },
    },
  ],
  permissions: {
    network: [
      {
        value: "accounts.google.com",
        purpose: {
          zh: "将用户引导至 Google 登录，并读取 Google 公布的 OpenID 配置以核对端点。",
          en: "Direct users to Google sign-in and read Google’s published OpenID configuration to verify endpoints.",
        },
      },
      {
        value: "oauth2.googleapis.com",
        purpose: {
          zh: "用授权码换取 Google 身份令牌，并检查超级管理员保存的客户端凭据。",
          en: "Exchange authorization codes for Google ID tokens and check the OAuth client credentials saved by a super admin.",
        },
      },
      {
        value: "www.googleapis.com",
        purpose: {
          zh: "取得 Google 的公开签名密钥以验证登录身份令牌。",
          en: "Retrieve Google’s public signing keys to verify sign-in ID tokens.",
        },
      },
    ],
    setupChecks: [
      {
        value: "google-discovery",
        purpose: {
          zh: "检查 Google 公布的 OpenID 端点是否与插件所用端点一致。",
          en: "Check that Google’s published OpenID endpoints match the endpoints the plugin uses.",
        },
      },
      {
        value: "google-client",
        purpose: {
          zh: "向 Google 发送一次客户端凭据检查，帮助超级管理员在启用登录前发现配置错误。",
          en: "Send one client credential probe to Google so the super admin can catch setup errors before enabling sign-in.",
        },
      },
    ],
  },
  config: { deployment: GoogleDeployment },
  setup(ctx) {
    const http: ExtensionNet["fetch"] = (url, init) => ctx.net.fetch(url, init);
    ctx.provide(IDENTITY_SOURCE_EXTENSION_POINT, createGoogleIdentitySource(http));
    ctx.setup.check("google-discovery", discoveryCheck(http));
    ctx.setup.check("google-client", clientCheck(http));
  },
});
