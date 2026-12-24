import {
  configJsonSchema,
  isModelError,
  isPlatformOnly,
  type ModelProvider,
  type ModelRequest,
  NetDeniedError,
} from "@capybara-hq/plugin-sdk";
import { type FakeModelServer, startFakeModelServer } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import plugin, { createOpenAICompatibleProvider, type EndpointConfig } from "../src/index.js";
import { chatRoutes } from "./fixtures.js";

/**
 * Org-overridable `endpoints` and `apiKeys` (core#720): an org copy is resolved as a whole per
 * call. The kernel's network client uses platform scope for a platform endpoint and org scope for
 * an org's own endpoint.
 */

type SetupCtx = Parameters<typeof plugin.setup>[0];
type NetFetch = (url: string, init?: RequestInit, opts?: { orgId?: string }) => Promise<Response>;

const ORG = "org-1";

const model = { id: "m", contextWindow: 128_000, maxOutputTokens: 8192 };

let server: FakeModelServer;
beforeAll(async () => {
  const chat = chatRoutes("generic");
  server = await startFakeModelServer((request) =>
    request.path === "/redirect/chat/completions"
      ? { status: 307, headers: { location: "/v1/chat/completions" }, json: {} }
      : chat(request),
  );
});
afterAll(async () => {
  await server?.stop();
});

const platformEndpoint = (): EndpointConfig => ({
  name: "plat",
  baseUrl: `${server.url}/v1`,
  dialect: "generic",
  models: [model],
});

/**
 * Runs the extension's setup over a fake ctx and returns the provider it registered. With `live`,
 * `ctx.config` reads `live.config` each time (a hot platform change).
 */
function setup(config: unknown, netFetch: NetFetch, live?: { config: unknown }): ModelProvider {
  let provided: ModelProvider | undefined;
  const ctx = {
    get config() {
      return live === undefined ? config : live.config;
    },
    net: { fetch: netFetch },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    provide: (_point: string, impl: ModelProvider) => {
      provided = impl;
    },
  } as unknown as SetupCtx;
  plugin.setup(ctx);
  if (provided === undefined) throw new Error("setup provided no model provider");
  return provided;
}

const req = (modelId: string): ModelRequest => ({
  model: modelId,
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: [],
  maxOutputTokens: 256,
  params: {},
});

async function drain(
  p: ModelProvider,
  r: ModelRequest,
  opts: { orgId?: string; config?: unknown },
) {
  for await (const _ of p.stream(r, { signal: new AbortController().signal, ...opts })) {
    // drain
  }
}

describe("org-overridable endpoints and apiKeys", () => {
  it("leaves both fields overridable (not platform-only)", () => {
    const schema = plugin.config?.deployment as z.ZodObject | undefined;
    const shape = (schema?.shape ?? {}) as Record<string, z.ZodTypeAny>;
    expect(isPlatformOnly(shape.endpoints as z.ZodTypeAny)).toBe(false);
    expect(isPlatformOnly(shape.apiKeys as z.ZodTypeAny)).toBe(false);
  });

  it("setup with an empty platform config does not throw and lists no models", async () => {
    const net = vi.fn<NetFetch>();
    const p = setup({}, net);
    expect(await p.listModels()).toEqual([]);
  });

  it("an org copy keeping a platform endpoint uses platform network scope with the org's key", async () => {
    const net = vi.fn<NetFetch>(fetch);
    const p = setup({ endpoints: [platformEndpoint()], apiKeys: { plat: "sk-platform" } }, net);
    const before = server.requests.length;
    await drain(p, req("plat/m"), {
      orgId: ORG,
      config: { endpoints: [platformEndpoint()], apiKeys: { plat: "sk-org" } },
    });
    expect(net).toHaveBeenCalledExactlyOnceWith(
      `${platformEndpoint().baseUrl}/chat/completions`,
      expect.any(Object),
      {},
    );
    const sent = server.requests.slice(before).at(-1);
    expect(sent?.headers.authorization).toBe("Bearer sk-org");
  });

  it("a copy with apiKeys {} calls the kept endpoint without Authorization", async () => {
    const net = vi.fn<NetFetch>(fetch);
    const p = setup({ endpoints: [platformEndpoint()], apiKeys: { plat: "sk-platform" } }, net);
    const before = server.requests.length;
    await drain(p, req("plat/m"), {
      orgId: ORG,
      config: { endpoints: [platformEndpoint()], apiKeys: {} },
    });
    expect(net).toHaveBeenCalledExactlyOnceWith(
      `${platformEndpoint().baseUrl}/chat/completions`,
      expect.any(Object),
      {},
    );
    const sent = server.requests.slice(before).at(-1);
    expect(sent).toBeDefined();
    expect(sent?.headers.authorization).toBeUndefined();
  });

  it("refuses a redirect without sending the chat request to the second path", async () => {
    const endpoint = { ...platformEndpoint(), baseUrl: `${server.url}/redirect` };
    const net = vi.fn<NetFetch>(fetch);
    const p = setup({ endpoints: [endpoint] }, net);
    const before = server.requests.length;
    await expect(drain(p, req("plat/m"), { orgId: ORG })).rejects.toThrow();
    expect(net.mock.calls[0]?.[1]?.redirect).toBe("error");
    expect(server.requests.slice(before).map((r) => r.path)).toEqual([
      "/redirect/chat/completions",
    ]);
  });

  it("an org's own endpoint at a private address is refused through the net fetch", async () => {
    const net = vi.fn<NetFetch>(async () => {
      throw new NetDeniedError(
        "net.private_address",
        "10.0.0.2",
        "Requests to 10.0.0.2 (a private address) are not allowed.",
      );
    });
    const p = setup({ endpoints: [platformEndpoint()] }, net);
    const mine: EndpointConfig = {
      name: "mine",
      baseUrl: "http://10.0.0.2/v1",
      dialect: "generic",
      models: [model],
    };
    const err = await drain(p, req("mine/m"), {
      orgId: ORG,
      config: { endpoints: [platformEndpoint(), mine], apiKeys: { mine: "sk-org" } },
    }).catch((e: unknown) => e);
    expect(net).toHaveBeenCalled();
    const [url, init, opts] = net.mock.calls[0] ?? [];
    expect(init?.redirect).toBe("error");
    expect(String(url)).toMatch(/^http:\/\/10\.0\.0\.2\/v1\//);
    expect(opts).toEqual({ orgId: ORG });
    expect(isModelError(err)).toBe(true);
    expect((err as { kind?: string }).kind).toBe("invalid_request");
    expect((err as Error).message).toContain("10.0.0.2");
  });

  it("an org copy never borrows a platform key for an endpoint it lacks a key for", async () => {
    const net = vi.fn<NetFetch>(fetch);
    const p = setup({ endpoints: [platformEndpoint()], apiKeys: { plat: "sk-platform" } }, net);
    const before = server.requests.length;
    await drain(p, req("plat/m"), { orgId: ORG, config: { endpoints: [platformEndpoint()] } });
    const sent = server.requests.slice(before).at(-1);
    expect(sent?.headers.authorization).toBeUndefined();
  });

  it("lists the org copy's models, not the platform's", async () => {
    const p = setup({ endpoints: [platformEndpoint()] }, vi.fn<NetFetch>());
    const own: EndpointConfig = { ...platformEndpoint(), name: "own" };
    const models = await p.listModels({ orgId: ORG, config: { endpoints: [own] } });
    expect(models.map((m) => m.id)).toEqual(["own/m"]);
  });

  it("without a net client, an org's own URL is refused as invalid_request and nothing is fetched", async () => {
    const p = createOpenAICompatibleProvider({ endpoints: [platformEndpoint()] });
    const own: EndpointConfig = {
      ...platformEndpoint(),
      name: "own",
      baseUrl: `${server.url}/own/v1`,
    };
    const before = server.requests.length;
    const err = await drain(p, req("own/m"), {
      orgId: ORG,
      config: { endpoints: [own] },
    }).catch((e: unknown) => e);
    expect(isModelError(err)).toBe(true);
    expect((err as { kind?: string }).kind).toBe("invalid_request");
    expect((err as Error).message).toContain("network client");
    expect(server.requests.length).toBe(before);
  });

  it("a hot platform change applies to both the default endpoints and the platform URLs", async () => {
    const net = vi.fn<NetFetch>(async (url, init) => {
      if (new URL(url).origin === server.url) return fetch(url, init);
      throw new NetDeniedError("net.private_address", "10.9.9.9", "Refused.");
    });
    const old: EndpointConfig = {
      ...platformEndpoint(),
      name: "old",
      baseUrl: "http://10.9.9.9/v1",
    };
    const live = { config: { endpoints: [old] } as unknown };
    const p = setup(undefined, net, live);
    expect((await p.listModels()).map((m) => m.id)).toEqual(["old/m"]);

    live.config = { endpoints: [platformEndpoint()], apiKeys: { plat: "sk-platform" } };
    expect((await p.listModels()).map((m) => m.id)).toEqual(["plat/m"]);
    const before = server.requests.length;
    await drain(p, req("plat/m"), {});
    expect(net).toHaveBeenCalledExactlyOnceWith(
      `${platformEndpoint().baseUrl}/chat/completions`,
      expect.any(Object),
      {},
    );
    expect(server.requests.slice(before).at(-1)?.headers.authorization).toBe("Bearer sk-platform");

    // The old URL is no longer the platform's: an org copy keeping it is guarded
    const err = await drain(p, req("old/m"), { orgId: ORG, config: { endpoints: [old] } }).catch(
      (e: unknown) => e,
    );
    expect(net.mock.calls.at(-1)?.[2]).toEqual({ orgId: ORG });
    expect((err as { kind?: string }).kind).toBe("invalid_request");
  });
});

it("binds brokered chat to the selected endpoint and leaves keyless calls unauthenticated", async () => {
  const endpoints = ["a", "b"].map((name) => ({
    ...platformEndpoint(),
    name,
    baseUrl: `https://${name}.example/v1`,
  }));
  const config = {
    endpoints,
    get apiKeys(): never {
      throw new Error("read apiKeys");
    },
  };
  const sent: unknown[] = [];
  const redirects: unknown[] = [];
  let provider!: ModelProvider;
  const reference = vi.fn(async (id: string) => id);
  await plugin.setup({
    config,
    secrets: { configReference: reference },
    provide: (_: unknown, p: ModelProvider) => {
      provider = p;
    },
    net: {
      fetch(url: string, init: RequestInit, opts: { secretRef?: string }) {
        redirects.push(init.redirect);
        sent.push([url, new Headers(init.headers).get("authorization"), opts.secretRef]);
        return fetch(`${server.url}/v1/chat/completions`, init);
      },
    },
  } as never);
  await provider.listModels({ config, credentialPresent: {} });
  for (const name of ["a", "b"]) {
    const call = { config, credentialPresent: { apiKeys: name === "a" } };
    await drain(provider, req(`${name}/m`), call);
  }
  expect(reference).toHaveBeenCalledTimes(1);
  expect(redirects).toEqual(["error", "error"]);
  expect(sent).toEqual([
    ["https://a.example/v1/chat/completions", null, "chat"],
    ["https://b.example/v1/chat/completions", null, undefined],
  ]);
  expect(plugin.permissions?.credentialPlacements).toMatchObject([
    {
      id: "chat",
      field: "apiKeys",
      operation: "model-provider.stream",
      destination: { kind: "model-endpoint", field: "endpoints" },
      method: "POST",
      pathPrefix: "/chat/completions",
      placement: { kind: "bearer" },
    },
  ]);
});

it("validates endpoint names without a pattern in the isolated schema", () => {
  expect(JSON.stringify(configJsonSchema(plugin.config?.deployment as never))).not.toContain(
    '"pattern"',
  );
});
