import { defineExtension, PUSH_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { apnsCredentialsCheck } from "./check.js";
import { ApnsDeployment } from "./config.js";
import { createApnsProvider } from "./send.js";

export { apnsCredentialsCheck } from "./check.js";
export { ApnsDeployment } from "./config.js";
export {
  APPLE_ORIGINS,
  type ApnsNet,
  createApnsBrokered,
  createApnsProvider,
  mapApnsAnswer,
} from "./send.js";

/**
 * Apple Push Notification service (`push-provider@1`): token-based authentication with a `.p8`
 * signing key from the deployment config, one HTTP/2 request per device to `api.push.apple.com`
 * or `api.sandbox.push.apple.com` by bundle. The provider token is shared through `ctx.kv`
 * (40 minutes). The platform setup guide `guides/apns-key.md` has one check, `apns-credentials`.
 * `permissions.network` is informational.
 */
export default defineExtension({
  name: "push-apns",
  version: "0.1.0-rc.5",
  sdk: "^0.1.0-rc.102",
  provides: [
    {
      value: PUSH_PROVIDER_EXTENSION_POINT,
      purpose: {
        zh: "通过 Apple Push Notification service 向已注册的 iOS 设备发送平台通知。",
        en: "Delivers platform notifications to registered iOS devices through Apple Push Notification service.",
      },
    },
  ],
  permissions: {
    network: [
      {
        value: "api.push.apple.com",
        purpose: {
          zh: "向 Apple 的正式推送服务发送通知，并验证正式应用的推送签名。",
          en: "Sends notifications and verifies push signing for production apps with Apple's production push service.",
        },
      },
      {
        value: "api.sandbox.push.apple.com",
        purpose: {
          zh: "向 Apple 的开发推送服务发送通知，并验证开发应用的推送签名。",
          en: "Sends notifications and verifies push signing for development apps with Apple's sandbox push service.",
        },
      },
    ],
    setupChecks: [
      {
        value: "apns-credentials",
        purpose: {
          zh: "让超级管理员检查 Apple 是否接受每个已配置环境的签名凭据，无需向真实设备发送通知。",
          en: "Lets the super administrator check whether Apple accepts the signing credentials for each configured environment without notifying a real device.",
        },
      },
    ],
    kv: {
      purpose: {
        zh: "让平台副本共享 Apple 推送签名令牌，避免频繁更新令牌导致 Apple 拒绝请求。",
        en: "Shares the Apple push signing token across platform replicas to avoid Apple's limits on frequent token updates.",
      },
    },
    // Reviewed delivery endpoints for an isolated revision: the kernel signs the ES256 provider
    // token from the platform's .p8 key, places the device token in the path and sends. The
    // trusted HTTP/2 path below (rawEgress) stays for the in-process revision.
    pushDelivery: [
      {
        id: "production",
        origin: "https://api.push.apple.com",
        method: "POST",
        path: "/3/device/__CAPYBARA_PUSH_TOKEN__",
        token: { kind: "path-segment" },
        credential: {
          scheme: "apns-provider-token",
          privateKeyField: "key",
          teamIdField: "teamId",
          keyIdField: "keyId",
        },
        purpose: {
          zh: "由平台用 Apple 签名密钥签发令牌，把通知发到正式应用的设备。",
          en: "Lets the platform sign with the Apple key and deliver notifications to devices of production apps.",
        },
      },
      {
        id: "sandbox",
        origin: "https://api.sandbox.push.apple.com",
        method: "POST",
        path: "/3/device/__CAPYBARA_PUSH_TOKEN__",
        token: { kind: "path-segment" },
        credential: {
          scheme: "apns-provider-token",
          privateKeyField: "key",
          teamIdField: "teamId",
          keyIdField: "keyId",
        },
        purpose: {
          zh: "由平台用 Apple 签名密钥签发令牌，把通知发到开发构建的设备。",
          en: "Lets the platform sign with the Apple key and deliver notifications to devices of development builds.",
        },
      },
    ],
    fullAccess: {
      rawEgress: {
        purpose: {
          zh: "直接建立 Apple 推送所需的 HTTP/2 会话，复用连接发送同一批通知并支持逐条取消。",
          en: "Opens the HTTP/2 sessions Apple requires for push delivery, reusing a connection for a batch and supporting cancellation of individual requests.",
        },
      },
    },
  },
  config: { deployment: ApnsDeployment },
  setup(ctx) {
    const provider = createApnsProvider({
      config: ApnsDeployment.parse(ctx.config),
      get kv() {
        return ctx.kv;
      },
    });
    ctx.provide(PUSH_PROVIDER_EXTENSION_POINT, provider);
    ctx.setup.check(
      "apns-credentials",
      apnsCredentialsCheck({
        get kv() {
          return ctx.kv;
        },
      }),
    );
  },
});
