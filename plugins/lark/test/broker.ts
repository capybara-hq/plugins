import { testLarkChannel } from "@capybara-hq/testing";
import { createLarkChannel as create, type LarkChannelOptions } from "../src/channel.js";
import plugin from "../src/index.js";

export function createLarkChannel(
  opts: LarkChannelOptions & { loginApp?: { appId: string; appSecret: string } },
) {
  return testLarkChannel(
    create({ ...opts, ...(opts.loginApp && { loginAppId: opts.loginApp.appId }) }),
    plugin,
    { apiUrl: opts.apiUrl, ...opts.loginApp },
    new URL("../src/index.ts", import.meta.url).href,
    opts.apiUrl.startsWith("http://127.0.0.1:") ? opts.apiUrl : undefined,
  );
}
