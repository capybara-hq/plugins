import { type ArkDiscovery, type ArkDiscoveryResult, ModelError } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { listEndpoints } from "../src/endpoints.js";
import { createArkProvider } from "../src/index.js";
import { MODELS_BODY, SEED } from "./fixtures.js";

const full = {
  ok: true as const,
  Result: {
    Items: Array.from({ length: 100 }, (_, i) => ({
      Id: `ep-${i}`,
      Name: "test",
      Status: "Running",
    })),
  },
};

it.each([
  ["management_credentials_invalid", "auth"],
  ["management_access_denied", "auth"],
  ["management_refused", "invalid_request"],
  ["management_transport", "network"],
  ["management_unavailable", "server"],
  ["management_vendor_error", "server"],
  ["management_invalid_response", "server"],
] as const)("maps %s to a safe ModelError without retrying", async (reason, kind) => {
  const page = vi.fn<ArkDiscovery["listEndpoints"]>().mockResolvedValue({ ok: false, reason });
  const error = await listEndpoints({ present: true, listEndpoints: page }).catch(
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ModelError);
  expect(error).toMatchObject({ kind, message: reason });
  expect(error).not.toHaveProperty("cause");
  expect(page).toHaveBeenCalledTimes(1);
});

it("paginates closed results without a total and stops on a short page", async () => {
  const page = vi
    .fn<ArkDiscovery["listEndpoints"]>()
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce({
      ok: true,
      Result: { Items: [{ Id: "ep-last", Name: "last", Status: "Running" }] },
    });
  const endpoints = await listEndpoints({ present: true, listEndpoints: page });
  expect(page.mock.calls).toEqual([
    [{ PageNumber: 1, PageSize: 100 }],
    [{ PageNumber: 2, PageSize: 100 }],
  ]);
  expect(endpoints.at(-1)?.Id).toBe("ep-last");
});

it.each(["management_credentials_invalid", "management_access_denied"] as const)(
  "warns with %s and keeps the catalog if a later page fails",
  async (reason) => {
    const warn = vi.fn();
    const provider = createArkProvider({
      apiKey: "fixture",
      net: { fetch: async () => Response.json(MODELS_BODY) },
      log: { warn },
    });
    const denial = {
      ok: false,
      reason,
      message: "vendor-fixture",
    } as const;
    const page = vi
      .fn<ArkDiscovery["listEndpoints"]>()
      .mockResolvedValueOnce(full)
      .mockResolvedValueOnce(denial);
    const models = await provider.listModels({
      arkDiscovery: { present: true, listEndpoints: page },
    });
    expect(page).toHaveBeenCalledTimes(2);
    expect(models.some((m) => m.id === SEED)).toBe(true);
    expect(models.some((m) => m.id.startsWith("ep-"))).toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("vendor-fixture");
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      kind: "auth",
      reason,
    });
  },
);

it("discards unexpected broker exception text without warning with it", async () => {
  const warn = vi.fn();
  const provider = createArkProvider({
    apiKey: "fixture",
    net: { fetch: async () => Response.json(MODELS_BODY) },
    log: { warn },
  });
  await provider.listModels({
    arkDiscovery: {
      present: true,
      listEndpoints: async () => {
        throw new Error("secret-fixture");
      },
    },
  });
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
    kind: "network",
    reason: "management_transport",
  });
  expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-fixture");
});

it("aborts discovery without a partial catalog", async () => {
  const ctrl = new AbortController();
  const provider = createArkProvider({
    apiKey: "fixture",
    net: { fetch: async () => Response.json(MODELS_BODY) },
  });
  const page = vi.fn(async (): Promise<ArkDiscoveryResult> => {
    ctrl.abort();
    return full;
  });
  await expect(
    provider.listModels({
      signal: ctrl.signal,
      arkDiscovery: { present: true, listEndpoints: page },
    }),
  ).rejects.toMatchObject({ kind: "aborted" });
  expect(page).toHaveBeenCalledTimes(1);
});

it("does not discover when the pair is absent", async () => {
  const page = vi.fn<ArkDiscovery["listEndpoints"]>();
  const provider = createArkProvider({
    apiKey: "fixture",
    net: { fetch: async () => Response.json(MODELS_BODY) },
  });
  const models = await provider.listModels({
    arkDiscovery: { present: false, listEndpoints: page },
  });
  expect(models.some((m) => m.id === SEED)).toBe(true);
  expect(page).not.toHaveBeenCalled();
});
