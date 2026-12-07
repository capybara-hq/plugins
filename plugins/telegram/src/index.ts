import { CHANNEL_EXTENSION_POINT, defineExtension } from "@capybara-hq/plugin-sdk";
import { createTelegramChannel } from "./channel.js";
import { TelegramDeployment } from "./config.js";

export { createTelegramChannel, type TelegramChannelOptions } from "./channel.js";
export { TelegramConnection, TelegramDeployment } from "./config.js";

/**
 * Telegram plugin: a `channel@1` bot over the Bot API (long polling or webhook). The bot token comes
 * per channel connection from the kernel.
 */
export default defineExtension({
  name: "telegram",
  version: "0.1.0-rc.19",
  sdk: "^0.1.0-rc.106",
  provides: [
    {
      value: CHANNEL_EXTENSION_POINT,
      purpose: {
        zh: "让 Telegram 用户在私聊和群组中与平台智能体对话，并在原聊天中接收回复和文件。",
        en: "Lets Telegram users talk to platform agents in private chats and groups and receive replies and files in the original chat.",
      },
    },
  ],
  permissions: {
    net: {
      privateEndpoints: [
        {
          alias: "telegram-api",
          purpose: {
            zh: "在平台把 Telegram Bot API 地址配置为自建的内网服务时，经运维方配置的 telegram-api 端点别名访问它。",
            en: "Reach a self-hosted Telegram Bot API server through the operator's telegram-api alias when the platform points it at a private address.",
          },
        },
      ],
    },
    network: [
      {
        value: "api.telegram.org",
        purpose: {
          zh: "连接 Telegram Bot API 来验证机器人、接收更新、发送和编辑消息、上传附件并确认按钮点击。",
          en: "Calls the Telegram Bot API to verify the bot, receive updates, send and edit messages, upload attachments, and acknowledge button presses.",
        },
      },
    ],
    kv: {
      purpose: {
        zh: "保存机器人的轮询进度、话题记录和卡片按钮标记，以便平台副本接手后继续处理。",
        en: "Stores bot polling offsets, topic records, and card button tokens so another platform replica can resume processing them.",
      },
    },
  },
  config: { deployment: TelegramDeployment },
  setup(ctx) {
    const { apiUrl } = TelegramDeployment.parse(ctx.config ?? {});
    ctx.provide(
      CHANNEL_EXTENSION_POINT,
      createTelegramChannel({
        apiUrl,
        log: ctx.log,
        get kv() {
          return ctx.kv;
        },
        fetch: ctx.net.fetch,
      }),
    );
  },
});
