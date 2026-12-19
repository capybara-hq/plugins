import {
  isModelError,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@capybara-hq/plugin-sdk";
import { type FakeModelServer, startFakeModelServer } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import plugin, { createOpenAIProvider } from "../src/index.js";
import { openaiRoutes, platformNetFetch, refusingNetFetch } from "./fixtures.js";

const model = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  contextWindow: 400_000,
  maxOutputTokens: 128_000,
  reasoning: true,
  vision: true,
  ...over,
});

const req = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "org-model",
  system: [{ text: "Be brief.", cache: false }],
  messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
  tools: [],
  maxOutputTokens: 256,
  params: {},
  ...over,
});

const signal = new AbortController().signal;
async function drain(it: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}
const failure = async (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );

let server: FakeModelServer;
beforeAll(async () => {
  server = await startFakeModelServer(openaiRoutes());
});
afterAll(async () => {
  await server?.stop();
});

describe("openai: org-overridable config", () => {
  it("setup with an empty platform config does not throw", () => {
    const provided: unknown[] = [];
    const ctx = {
      config: {},
      log: { warn() {} },
      net: { fetch: refusingNetFetch },
      provide: (_point: string, impl: unknown) => provided.push(impl),
    };
    expect(() => plugin.setup?.(ctx as never)).not.toThrow();
    expect(provided).toHaveLength(1);
  });

  it("an org config without an API key is auth before any request, never the platform key", async () => {
    const before = server.requests.length;
    const p = createOpenAIProvider({
      apiKey: "sk-platform",
      baseUrl: `${server.url}/v1`,
      models: [model("platform-model")],
      netFetch: platformNetFetch,
    });
    const config = { baseUrl: `${server.url}/v1`, models: [model("org-model")] };
    for (const run of [
      () => p.listModels({ config }),
      () => drain(p.stream(req(), { signal, config })),
    ]) {
      const e = await failure(run());
      expect(isModelError(e) && e.kind).toBe("auth");
    }
    expect(server.requests.length).toBe(before);
  });

  it("maps a kernel net refusal of an org base URL to invalid_request naming the host", async () => {
    const seen: string[] = [];
    const p = createOpenAIProvider({
      apiKey: "sk-platform",
      baseUrl: `${server.url}/v1`,
      models: [],
      imageModels: ["gpt-image-2.6-flare"],
      netFetch: async (url) => {
        seen.push(String(url));
        const host = new URL(String(url)).hostname;
        throw Object.assign(
          new Error(`Access to ${host} is refused: it resolves to a private or reserved address.`),
          { name: "NetDeniedError", code: "net.private_address", host },
        );
      },
    });
    const config = {
      apiKey: "sk-org",
      baseUrl: "https://10.0.0.1",
      models: [model("org-model")],
      imageModels: ["gpt-image-2.6-flare"],
    };
    const opts = { signal, config, orgId: "org-1" };
    const imageReq = {
      model: "gpt-image-2.6-flare",
      prompt: "a red square",
      size: { width: 1024, height: 1024 },
      n: 1,
      params: {},
    };
    for (const run of [
      () => drain(p.stream(req(), opts)),
      () => p.generateImage?.(imageReq, opts) ?? Promise.reject(new Error("no generateImage")),
    ]) {
      const e = await failure(run());
      expect(isModelError(e) && e.kind).toBe("invalid_request");
      expect((e as Error).message).toContain("10.0.0.1");
      expect((e as Error).message).toContain("refused by the platform's network rules");
    }
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toContain("https://10.0.0.1");
  });

  it("uses the org's key, models, organization, summary setting and image models", async () => {
    const platformUrl = `${server.url}/v1`;
    const p = createOpenAIProvider({
      apiKey: "sk-platform",
      baseUrl: platformUrl,
      models: [model("platform-model")],
      netFetch: platformNetFetch,
    });
    const config = {
      apiKey: "sk-org",
      baseUrl: platformUrl,
      organization: "org_acme",
      models: [model("org-model")],
      reasoningSummary: "off",
      imageModels: ["gpt-image-2.6-flare"],
    };
    const listed = await p.listModels({ config, orgId: "org-1" });
    expect(listed.map((m) => m.id)).toEqual(["org-model", "gpt-image-2.6-flare"]);
    // reasoningSummary "off": no `thinking` parameter is declared
    expect(listed[0]?.parameters.map((x) => x.key)).toEqual(["effort"]);

    server.requests.length = 0;
    const events = await drain(p.stream(req(), { signal, config, orgId: "org-1" }));
    expect(events.at(-1)?.type).toBe("message_complete");
    expect(server.requests[0]?.headers.authorization).toBe("Bearer sk-org");
    expect(server.requests[0]?.headers["openai-organization"]).toBe("org_acme");
    const sent = server.requests[0]?.body as { reasoning?: { summary?: string } } | undefined;
    expect(sent?.reasoning?.summary).toBeUndefined();

    const img = await p.generateImage?.(
      {
        model: "gpt-image-2.6-flare",
        prompt: "a red square",
        size: { width: 1024, height: 1024 },
        n: 1,
        params: {},
      },
      { signal, config, orgId: "org-1" },
    );
    expect(img?.images).toHaveLength(1);
    expect(server.requests.at(-1)?.headers.authorization).toBe("Bearer sk-org");

    // The platform's own model is not the org's
    const e = await failure(drain(p.stream(req({ model: "platform-model" }), { signal, config })));
    expect(isModelError(e) && e.kind).toBe("invalid_request");
  });

  it("an invalid org config is invalid_request", async () => {
    const p = createOpenAIProvider({ netFetch: refusingNetFetch });
    const e = await failure(p.listModels({ config: { apiKey: "sk", baseUrl: "not a url" } }));
    expect(isModelError(e) && e.kind).toBe("invalid_request");
  });
});

it("uses brokered references without reading the API key or sending SDK credentials", async () => {
  const config = {
    get apiKey(): never {
      throw new Error("read apiKey");
    },
    baseUrl: `${server.url}/v1`,
    models: [model("org-model")],
  };
  let provider!: ModelProvider;
  const sent: unknown[] = [];
  await plugin.setup({
    config,
    secrets: { configReference: async (id: string) => id },
    provide: (_: unknown, p: ModelProvider) => {
      provider = p;
    },
    net: {
      fetch(url: string, init: RequestInit, opts: { secretRef?: string }) {
        const headers = new Headers(init.headers);
        sent.push([
          new URL(url).pathname,
          headers.get("authorization"),
          headers.get("x-api-key"),
          opts.secretRef,
        ]);
        return fetch(url, init);
      },
    },
  } as never);
  const call = { config, credentialPresent: { apiKey: true } };
  await provider.listModels({ config, credentialPresent: {} });
  await drain(provider.stream(req(), { signal, ...call }));
  expect(sent).toEqual([["/v1/responses", null, null, "responses"]]);
});
