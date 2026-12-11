import { defineExtension, PUSH_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { ApnsDeployment } from "./config.js";
import { createApnsProvider } from "./send.js";

export { ApnsDeployment } from "./config.js";
export {
  APPLE_ORIGINS,
  BROKER_ONLY,
  createApnsBrokered,
  createApnsProvider,
  mapApnsAnswer,
} from "./send.js";

/**
 * Apple Push Notification service (`push-provider@1`), brokered only: the kernel's push broker
 * signs the ES256 provider token from the deployment's `.p8` key, places the device token and sends
 * one request per device to `api.push.apple.com` or `api.sandbox.push.apple.com` by bundle
 * (`permissions.pushDelivery`). The extension builds the uncredentialed request and classifies the
 * answer; it never reads the signing key. `permissions.network` is informational.
 */
export default defineExtension({
  name: "push-apns",
  version: "0.1.0-rc.7",
  sdk: "^0.1.0-rc.111",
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
    // Reviewed delivery endpoints: the kernel signs the ES256 provider token from the platform's
    // .p8 key, places the device token in the path and sends. Delivery is brokered only.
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
  },
  config: { deployment: ApnsDeployment },
  setup(ctx) {
    // only the public bundles are read: the signing key stays with the kernel's push broker
    ctx.provide(PUSH_PROVIDER_EXTENSION_POINT, createApnsProvider({ config: ctx.config }));
  },
});
