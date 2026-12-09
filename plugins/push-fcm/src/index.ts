import { defineExtension, PUSH_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { credentialsCheck } from "./check.js";
import { FcmDeployment } from "./config.js";
import { FCM_ENDPOINTS, type FcmEndpoints } from "./oauth.js";
import { makeFcmProvider } from "./provider.js";

export { credentialsCheck } from "./check.js";
export { FcmDeployment, parseServiceAccount } from "./config.js";
export { FCM_ENDPOINTS, type FcmEndpoints } from "./oauth.js";
export { createFcmBrokered, makeFcmProvider } from "./provider.js";

// The manifest identity at the top level, where `capybara-plugin sync-versions` finds its version.
// capybara:allow-module-state read-only manifest constants, never mutated
const MANIFEST = Object.freeze({
  name: "push-fcm",
  version: "0.1.0-rc.6",
  sdk: "^0.1.0-rc.102",
} as const);

/**
 * Firebase Cloud Messaging push provider (`push-provider@1`, FCM HTTP v1). Deployment config: the
 * service account key file (secret) and the Android application ids it covers. Access tokens come
 * from a JWT bearer exchange and are cached in `ctx.kv`. `endpoints` is the test seam (a local
 * fake); the packed extension always talks to Google.
 */
export function fcmExtension(endpoints: FcmEndpoints = FCM_ENDPOINTS) {
  return defineExtension({
    ...MANIFEST,
    provides: [
      {
        value: PUSH_PROVIDER_EXTENSION_POINT,
        purpose: {
          zh: "通过 Firebase 向已注册的 Android 设备发送平台通知。",
          en: "Delivers platform notifications to registered Android devices through Firebase.",
        },
      },
    ],
    permissions: {
      // The reviewed delivery endpoint of an isolated revision: the kernel exchanges the service
      // account for an access token, places the project id and the device token and sends. The
      // trusted path (kv token cache, ctx.net.fetch) stays for an in-process revision.
      pushDelivery: [
        {
          id: "messages",
          origin: "https://fcm.googleapis.com",
          method: "POST",
          path: "/v1/projects/__CAPYBARA_PUSH_PROJECT__/messages:send",
          token: { kind: "body-field", pointer: "/message/token" },
          credential: {
            scheme: "google-service-account",
            accountField: "serviceAccount",
            exchange: {
              origin: "https://oauth2.googleapis.com",
              path: "/token",
              scope: "https://www.googleapis.com/auth/firebase.messaging",
            },
          },
          purpose: {
            zh: "由平台用 Firebase 服务账号换取访问令牌，把通知发到已注册的 Android 设备。",
            en: "Lets the platform exchange the Firebase service account for an access token and deliver notifications to registered Android devices.",
          },
        },
      ],
      network: [
        {
          value: "oauth2.googleapis.com",
          purpose: {
            zh: "用已保存的服务账号向 Google 换取发送推送所需的访问令牌。",
            en: "Exchanges the saved service account's signed assertion for a Google access token used to send push notifications.",
          },
        },
        {
          value: "fcm.googleapis.com",
          purpose: {
            zh: "向 Firebase 提交通知内容和接收设备的注册令牌。",
            en: "Submits notification content and the receiving device's registration token to Firebase.",
          },
        },
      ],
      setupChecks: [
        {
          value: "fcm-credentials",
          purpose: {
            zh: "让超级管理员检查 Google 是否接受已保存的服务账号，无需发送通知。",
            en: "Lets the super administrator verify that Google accepts the saved service account without sending a notification.",
          },
        },
      ],
      kv: {
        purpose: {
          zh: "在令牌过期前让平台副本共享 Google 访问令牌，减少重复换取令牌的请求。",
          en: "Shares the Google access token across platform replicas until expiry to avoid repeated token exchanges.",
        },
      },
    },
    config: { deployment: FcmDeployment },
    setup(ctx) {
      const config = FcmDeployment.parse(ctx.config);
      ctx.provide(
        PUSH_PROVIDER_EXTENSION_POINT,
        makeFcmProvider({
          config,
          get kv() {
            return ctx.kv;
          },
          endpoints,
          fetch: ctx.net.fetch,
        }),
      );
      ctx.setup.check("fcm-credentials", credentialsCheck(ctx.net.fetch, endpoints));
    },
  });
}

export default fcmExtension();
