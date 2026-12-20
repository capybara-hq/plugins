import {
  type ModelProvider,
  type SetupCheckDefinition,
  validateSetupCheckResult,
} from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import plugin from "../src/index.js";
import { MODELS_BODY } from "./fixtures.js";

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
    setup: { check() {} },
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
  await provider.listModels({ config: { region: null }, credentialPresent: { apiKey: true } });
  expect(sent).toEqual([
    ["https://ark.cn-shanghai.volces.com/api/v3/models", null, "catalog"],
    ["https://ark.cn-beijing.volces.com/api/v3/models", null, "catalog"],
  ]);
});

const management = {
  get accessKeyId(): never {
    throw new Error("read accessKeyId");
  },
  get secretAccessKey(): never {
    throw new Error("read secretAccessKey");
  },
};

for (const tier of ["in-process", "isolated"] as const) {
  it.each(["setup", "call"])(
    `never reads management credentials in the ${tier} tier during %s`,
    async (phase) => {
      let provider!: ModelProvider;
      const config = { region: "cn-beijing", management };
      await plugin.setup({
        setup: { check() {} },
        config: phase === "setup" ? config : {},
        secrets:
          tier === "isolated"
            ? {
                configReference: async () => {
                  throw new Error("unexpected reference");
                },
              }
            : {},
        provide: (_: unknown, p: ModelProvider) => {
          provider = p;
        },
      } as never);
      await expect(
        provider.listModels({
          config: phase === "call" ? config : {},
          ...(tier === "isolated" && { credentialPresent: { apiKey: false } }),
        }),
      ).rejects.toMatchObject({ kind: "auth" });
    },
  );
}

it("declares only the kernel's signed ListEndpoints operation for the management pair", () => {
  expect(plugin.permissions?.arkDiscovery).toMatchObject({
    profile: "ark-v1",
    action: "ListEndpoints",
    accessKeyId: "management.accessKeyId",
    secretAccessKey: "management.secretAccessKey",
  });
});

for (const tier of ["in-process", "isolated"] as const) {
  it(`discovers endpoints through the broker in the ${tier} tier without receiving management keys`, async () => {
    const config = {
      region: "cn-beijing",
      management,
      ...(tier === "in-process" && { apiKey: "inference" }),
    };
    const data = vi.fn(async () => Response.json(MODELS_BODY));
    const listEndpoints = vi.fn(async () => ({
      ok: true as const,
      Result: {
        Items: [
          {
            Id: "ep-1",
            Name: "test",
            Status: "Running",
            ModelReference: {
              FoundationModel: { Name: "deepseek-v4-flash-ga", ModelVersion: "260731" },
            },
          },
        ],
      },
    }));
    let p!: ModelProvider;
    await plugin.setup({
      config,
      setup: { check() {} },
      net: { fetch: data },
      secrets: tier === "isolated" ? { configReference: async (id: string) => id } : {},
      provide: (_: unknown, impl: ModelProvider) => {
        p = impl;
      },
    } as never);
    const models = await p.listModels({
      config,
      arkDiscovery: { present: true, listEndpoints },
      ...(tier === "isolated" && { credentialPresent: { apiKey: true } }),
    });
    expect(listEndpoints).toHaveBeenCalledExactlyOnceWith({ PageNumber: 1, PageSize: 100 });
    expect(data).toHaveBeenCalledTimes(1);
    expect(models.map((m) => m.id)).toContain("ep-1");
  });
}

it("probes only page one and reports the fixed management denial in both languages", async () => {
  let check!: SetupCheckDefinition;
  const config = { management };
  await plugin.setup({
    config,
    provide() {},
    setup: {
      check: (_: string, c: SetupCheckDefinition) => {
        check = c;
      },
    },
  } as never);
  const listEndpoints = vi.fn(async () => ({
    ok: false as const,
    reason: "management_access_denied" as const,
  }));
  const result = await check.run({
    orgId: null,
    locale: "en",
    mode: null,
    config,
    target: { kind: "extension-deployment", plugin: "ark", config },
    signal: new AbortController().signal,
    arkDiscovery: { present: true, listEndpoints },
  });
  expect(listEndpoints).toHaveBeenCalledExactlyOnceWith({ PageNumber: 1, PageSize: 1 });
  expect(validateSetupCheckResult(result)).not.toHaveProperty("problem");
  expect(result.status).toBe("failing");
  expect(result.reason?.en).toContain("management_access_denied");
  expect(result.reason?.zh).toContain("management_access_denied");
});
