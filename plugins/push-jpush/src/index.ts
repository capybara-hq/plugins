import { defineExtension, PUSH_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { JPushDeployment } from "./config.js";
import { createJPushProvider } from "./jpush.js";

export { JPUSH_API, JPushDeployment, type JPushDeploymentConfig } from "./config.js";
export {
  BROKER_ONLY,
  createJPushBrokered,
  createJPushProvider,
  notifyIdOf,
  publicApplicationIds,
} from "./jpush.js";

/**
 * JPush push provider (`push-provider@1`) for Android phones in mainland China: JPush's own
 * channel plus the Huawei, Honor, Xiaomi, OPPO and vivo vendor channels, every message marked as a
 * service message. Brokered only: the kernel's push broker holds `appKey:masterSecret` and sends the
 * reviewed request (`permissions.pushDelivery`); the extension never reads the master secret.
 */
// capybara:allow-module-state read-only manifest constants, never mutated
const MANIFEST = Object.freeze({
  name: "push-jpush",
  version: "0.1.0-rc.5",
  sdk: "^0.1.0-rc.111",
} as const);

export function jpushExtension() {
  return defineExtension({
    ...MANIFEST,
    provides: [
      {
        value: PUSH_PROVIDER_EXTENSION_POINT,
        purpose: {
          zh: "通过极光及手机厂商的推送通道向已注册的 Android 设备发送平台通知。",
          en: "Delivers platform notifications to registered Android devices through JPush and handset vendors' push channels.",
        },
      },
    ],
    permissions: {
      // The reviewed delivery endpoint: the kernel adds HTTP Basic appKey:masterSecret, places the
      // registration id and sends.
      pushDelivery: [
        {
          id: "push",
          origin: "https://api.jpush.cn",
          method: "POST",
          path: "/v3/push",
          token: { kind: "body-field", pointer: "/audience/registration_id/0" },
          credential: { scheme: "basic", userField: "appKey", passwordField: "masterSecret" },
          purpose: {
            zh: "由平台用 AppKey 和 Master Secret 认证，经极光把通知发到已注册的 Android 设备。",
            en: "Lets the platform authenticate with the AppKey and Master Secret and deliver notifications to registered Android devices through JPush.",
          },
        },
      ],
      network: [
        {
          value: "api.jpush.cn",
          purpose: {
            zh: "连接极光 REST API，验证应用凭据并提交通知内容和设备注册标识。",
            en: "Calls the JPush REST API to verify app credentials and submit notification content and device registration IDs.",
          },
        },
      ],
    },
    config: { deployment: JPushDeployment },
    setup(ctx) {
      // only the public application ids are read: the master secret stays with the push broker
      ctx.provide(PUSH_PROVIDER_EXTENSION_POINT, createJPushProvider(ctx.config));
    },
  });
}

export default jpushExtension();
