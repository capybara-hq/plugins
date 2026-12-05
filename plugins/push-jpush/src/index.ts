import { defineExtension, PUSH_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { JPUSH_API, JPushDeployment } from "./config.js";
import { createCredentialsCheck, createJPushProvider } from "./jpush.js";

export { JPUSH_API, JPushDeployment, type JPushDeploymentConfig } from "./config.js";
export { createCredentialsCheck, createJPushProvider, notifyIdOf } from "./jpush.js";

/**
 * JPush push provider (`push-provider@1`) for Android phones in mainland China: JPush's own
 * channel plus the Huawei, Honor, Xiaomi, OPPO and vivo vendor channels, every message marked as a
 * service message. Platform deployment config only; the `jpush-app` setup guide's
 * `jpush-credentials` check verifies the credentials without sending.
 */
// capybara:allow-module-state read-only manifest constants, never mutated
const MANIFEST = Object.freeze({
  name: "push-jpush",
  version: "0.1.0-rc.3",
  sdk: "^0.1.0-rc.102",
} as const);

export function jpushExtension(baseUrl = JPUSH_API) {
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
      network: [
        {
          value: "api.jpush.cn",
          purpose: {
            zh: "连接极光 REST API，验证应用凭据并提交通知内容和设备注册标识。",
            en: "Calls the JPush REST API to verify app credentials and submit notification content and device registration IDs.",
          },
        },
      ],
      setupChecks: [
        {
          value: "jpush-credentials",
          purpose: {
            zh: "让超级管理员确认极光接受已保存的 AppKey 和 Master Secret，无需发送通知。",
            en: "Lets the super administrator confirm that JPush accepts the saved AppKey and Master Secret without sending a notification.",
          },
        },
      ],
    },
    config: { deployment: JPushDeployment },
    setup(ctx) {
      const cfg = JPushDeployment.parse(ctx.config);
      const options = { baseUrl, fetch: ctx.net.fetch };
      ctx.provide(PUSH_PROVIDER_EXTENSION_POINT, createJPushProvider(cfg, options));
      ctx.setup.check("jpush-credentials", createCredentialsCheck(options));
    },
  });
}

export default jpushExtension();
