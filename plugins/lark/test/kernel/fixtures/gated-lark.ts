import {
  CHANNEL_EXTENSION_POINT,
  type Channel,
  defineExtension,
  extensionDefinitionOf,
} from "@capybara-hq/plugin-sdk";
import lark from "../../../src/index.js";

export const REPLAY_MESSAGE_ID = "om_gateway_replay";
export const ACCEPTED_PATH = "/_test/accepted";

// Hold parsing before durable delivery so a gateway can be killed before acknowledgement.
export default defineExtension({
  ...extensionDefinitionOf(lark),
  setup(ctx) {
    const { apiUrl } = ctx.config as { apiUrl: string };
    return lark.setup(
      Object.create(ctx, {
        provide: {
          value(point: Parameters<typeof ctx.provide>[0], implementation: unknown) {
            if (point !== CHANNEL_EXTENSION_POINT) {
              ctx.provide(point, implementation);
              return;
            }

            const channel = implementation as Channel;
            ctx.provide(point, {
              ...channel,
              webhook: {
                async handle(args) {
                  if (!channel.webhook) throw new Error("Missing Lark webhook");
                  const result = await channel.webhook.handle(args);
                  if (
                    result.kind === "events" &&
                    result.events.some(
                      (event) => event.type === "message" && event.messageId === REPLAY_MESSAGE_ID,
                    )
                  ) {
                    const response = await fetch(new URL(ACCEPTED_PATH, apiUrl), {
                      method: "POST",
                      body: String(process.pid),
                      signal: args.signal,
                    });
                    if (!response.ok) throw new Error("The test did not release the Lark callback");
                    await response.text();
                  }
                  return result;
                },
              },
            } satisfies Channel);
          },
        },
      }),
    );
  },
});
