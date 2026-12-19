import type { ModelProvider } from "@capybara-hq/plugin-sdk";
import { expect, it } from "vitest";
import plugin from "../src/index.js";

it("brokers the selected Ark region without reading or inheriting a key", async () => {
  const sent: unknown[] = [];
  let provider!: ModelProvider;
  const config = {
    region: "cn-shanghai",
    get apiKey(): never {
      throw new Error("read apiKey");
    },
  };
  await plugin.setup({
    config,
    secrets: { configReference: async (id: string) => id },
    provide: (_: unknown, p: ModelProvider) => {
      provider = p;
    },
    net: {
      async fetch(url: string, init: RequestInit, opts: { secretRef?: string }) {
        sent.push([url, new Headers(init.headers).get("authorization"), opts.secretRef]);
        return Response.json({ data: [] });
      },
    },
  } as never);
  await provider.listModels({ config, credentialPresent: { apiKey: true } });
  await expect(
    provider.listModels({ config: { region: "cn-beijing" }, credentialPresent: { apiKey: false } }),
  ).rejects.toMatchObject({ kind: "auth" });
  expect(sent).toEqual([["https://ark.cn-shanghai.volces.com/api/v3/models", null, "catalog"]]);
});
