import {
  CHANNEL_EXTENSION_POINT,
  type Channel,
  defineExtension,
  extensionDefinitionOf,
} from "@capybara-hq/plugin-sdk";
import lark from "../../../src/index.js";

export const REPLAY_MESSAGE_ID = "om_gateway_replay";
export const ACCEPTED_PATH = "/_test/accepted";

// Keep the real Lark channel and kernel callback. Hold the callback's returned promise open
// after the kernel has accepted the message so the test can observe the socket before the ack.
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
              connect(args) {
                return channel.connect({
                  ...args,
                  async onEvent(event) {
                    await args.onEvent(event);
                    if (event.type !== "message" || event.messageId !== REPLAY_MESSAGE_ID) return;
                    const response = await fetch(new URL(ACCEPTED_PATH, apiUrl), {
                      method: "POST",
                      body: String(process.pid),
                      signal: args.signal,
                    });
                    if (!response.ok) throw new Error("The test did not release the Lark callback");
                    await response.text();
                  },
                });
              },
            } satisfies Channel);
          },
        },
      }),
    );
  },
});
