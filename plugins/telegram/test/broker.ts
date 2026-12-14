import type { Channel, ChannelBroker } from "@capybara-hq/plugin-sdk";
import { telegramApi as client } from "../src/api.js";
import { createTelegramChannel as provider, type TelegramChannelOptions } from "../src/channel.js";
import { TelegramConnection, type TelegramConnectionConfig } from "../src/config.js";
import { handleTelegramWebhook as dispatch } from "../src/webhook.js";

type Transport = { apiUrl: string; fetch: (url: string, init?: RequestInit) => Promise<Response> };

// Stand in for the host in protocol tests. Dual-replica tests exercise the actual host.
function transport(o: Transport, token: string): Pick<ChannelBroker, "request"> {
  return {
    async request(api, body, signal) {
      if (api.platform !== "telegram") throw new Error("Wrong API");
      return o.fetch(o.apiUrl.replace(/\/+$/, "") + "/bot" + token + "/" + api.method, {
        method: "POST",
        redirect: "error",
        ...(signal && { signal }),
        ...(body instanceof FormData
          ? { body }
          : body
            ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
            : {}),
      });
    },
  };
}
export function telegramApi(
  o: Transport & { token: string; timeoutMs?: number; uploadTimeoutMs?: number },
) {
  return client({ ...o, broker: transport(o, o.token) });
}
function verified(config: TelegramConnectionConfig, headers: Record<string, string>) {
  return (
    !!config.webhookSecret && headers["x-telegram-bot-api-secret-token"] === config.webhookSecret
  );
}
export async function handleTelegramWebhook({
  config,
  ...args
}: Parameters<typeof dispatch>[0] & { config: TelegramConnectionConfig }) {
  if (!verified(config, args.request.headers)) return { kind: "reject", status: 401 } as const;
  return dispatch(args);
}
export function createTelegramChannel({
  fetch,
  apiUrl,
  ...options
}: Transport & TelegramChannelOptions): Channel {
  const channel = provider(options);
  const { sendFile, webhook } = channel;
  if (!sendFile || !webhook) throw new Error("Expected a full Telegram channel");
  function bind<T extends { config: unknown }>(args: T) {
    const { botToken, webhookSecret } = TelegramConnection.parse(args.config);
    const broker = {
      ...transport({ fetch, apiUrl }, botToken),
      identity: { botId: botToken.split(":", 1)[0] ?? "" },
      credentialPresent: { botToken: true, webhookSecret: !!webhookSecret },
      configVersion: "test",
      async openSocket(): Promise<never> {
        throw new Error("Unexpected socket");
      },
      async upload() {
        throw new Error("Unexpected upload");
      },
    };
    return { ...args, config: {}, broker };
  }
  return {
    ...channel,
    verify: (a) => channel.verify(bind(a)),
    connect: (a) => channel.connect(bind(a)),
    send: (a) => channel.send(bind(a)),
    update: (a) => channel.update(bind(a)),
    sendFile: (a) => sendFile(bind(a)),
    webhook: {
      async handle(a) {
        if (!verified(TelegramConnection.parse(a.config), a.request.headers))
          return { kind: "reject", status: 401 };
        return webhook.handle({ ...bind(a), request: { ...a.request, headers: {} } });
      },
    },
  };
}
