import { assertValidDeclarations, isModelError, validateModelCache } from "@capybara-hq/plugin-sdk";
import {
  type FakeModelServer,
  type FakeResponse,
  startFakeModelServer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import extension, { createArkProvider } from "../src/index.js";
import { cacheMinTokens, cachesAutomatically } from "../src/tables.js";
import { DEEPSEEK, EMBED, errorJson, MODELS_BODY, SEED, SEEDREAM, SEEDREAM_4 } from "./fixtures.js";

describe("ark listModels", () => {
  let server: FakeModelServer;
  let next: () => FakeResponse;
  beforeAll(async () => {
    server = await startFakeModelServer(() => next());
  });
  afterAll(async () => {
    await server?.stop();
  });
  const provider = () =>
    createArkProvider({ net: { fetch }, apiKey: "ark-default", baseUrl: `${server.url}/api/v3` });

  it("lists the data plane's /models with the inference key", async () => {
    next = () => ({ status: 200, json: MODELS_BODY });
    const before = server.requests.length;
    const models = await provider().listModels();
    const r = server.requests.at(-1);
    expect(server.requests.length).toBe(before + 1);
    expect(r?.path).toBe("/api/v3/models");
    expect(r?.headers.authorization).toBe("Bearer ark-default");
    expect(models.map((m) => [m.id, m.kind])).toEqual([
      ["kimi-k3-1-pro-261024", "chat"],
      [SEED, "chat"],
      [DEEPSEEK, "chat"],
      ["glm-5-3-flash-260828", "chat"],
      ["doubao-seed-character-251128", "chat"],
      ["mystery-chat-260101", "chat"],
      [EMBED, "embedding"],
      ["doubao-embedding-vision-250615", "embedding"],
      [SEEDREAM, "image_generation"],
      [SEEDREAM_4, "image_generation"],
      ["doubao-seededit-3-0-i2i-250628", "image_generation"],
      ["doubao-seedance-2-5-260628", "video_generation"],
    ]);
    for (const m of models)
      expect(() => assertValidDeclarations("ark", m.parameters)).not.toThrow();
  });

  it("maps limits, capabilities and parameters per model", async () => {
    next = () => ({ status: 200, json: MODELS_BODY });
    const models = await provider().listModels();
    const by = (id: string) => models.find((m) => m.id === id);

    const seed = by(SEED);
    expect(seed).toMatchObject({
      displayName: "doubao-seed-2-0-lite (260428)",
      publisher: "ByteDance",
      contextWindow: 262144,
      maxOutputTokens: 131072,
      streamIdleTimeoutMs: 300000,
      capabilities: {
        tools: true,
        vision: true,
        documents: true,
        reasoning: true,
        // implicit context cache: the entry has features.cache
        midConversationSystem: false,
      },
    });
    expect(seed?.parameters.map((p) => p.key)).toEqual(["thinking", "effort", "temperature"]);
    const thinking = seed?.parameters.find((p) => p.key === "thinking");
    expect(thinking?.schema).toEqual({ type: "string", enum: ["off", "on"] });
    expect(thinking?.default).toBeUndefined();
    const effort = seed?.parameters.find((p) => p.key === "effort");
    // `minimal` / `none` are not standard effort levels
    expect(effort?.schema).toEqual({ type: "string", enum: ["low", "medium", "high"] });
    expect(effort?.default).toBe("medium");
    expect(seed?.parameters.find((p) => p.key === "temperature")?.default).toBeUndefined();

    const ds = by(DEEPSEEK);
    expect(ds).toMatchObject({
      publisher: "DeepSeek",
      capabilities: { vision: false, documents: false, reasoning: true },
    });
    expect(ds?.parameters.find((p) => p.key === "effort")?.schema).toEqual({
      type: "string",
      enum: ["low", "high", "max"],
    });

    // `max` is the API default for kimi
    expect(by("kimi-k3-1-pro-261024")?.parameters.find((p) => p.key === "effort")?.default).toBe(
      "max",
    );
    expect(by("kimi-k3-1-pro-261024")?.publisher).toBe("Moonshot AI");

    const character = by("doubao-seed-character-251128");
    expect(character).toMatchObject({
      contextWindow: 131072,
      maxOutputTokens: 32768,
      capabilities: { tools: false, reasoning: false, vision: false },
    });
    expect(character?.streamIdleTimeoutMs).toBeUndefined();
    expect(character?.parameters.map((p) => p.key)).toEqual(["temperature"]);

    const mystery = by("mystery-chat-260101");
    expect(mystery).toMatchObject({
      displayName: "mystery-chat",
      contextWindow: 32768,
      maxOutputTokens: 4096,
      // no features.cache and not a DeepSeek model
      capabilities: { tools: false, reasoning: false },
    });
  });

  it("reports caching from the entry's features.cache, else for DeepSeek models", () => {
    expect(cachesAutomatically("doubao-seed-2-1-pro-260915", { prefix_cache: true })).toBe(true);
    expect(cachesAutomatically("kimi-k3-1-pro-261024", { session_cache: true })).toBe(true);
    expect(
      cachesAutomatically("qwen3-32b-20250429", { prefix_cache: false, session_cache: false }),
    ).toBe(false);
    expect(cachesAutomatically("deepseek-v4-pro-ga-260813", undefined)).toBe(true);
    expect(cachesAutomatically("mystery-chat-260101", null)).toBe(false);
  });

  it("declares the implicit cache on the chat models that cache automatically", async () => {
    next = () => ({ status: 200, json: MODELS_BODY });
    const models = await provider().listModels();
    const by = (id: string) => models.find((m) => m.id === id);
    const implicit = {
      mechanism: "implicit",
      ttlOptions: [],
      ttlIsMinimum: false,
      refreshOnHit: false,
      ttlClock: "unknown",
      guaranteed: false,
    };
    // 2048 measured live on deepseek-v4-flash-ga-260731; 1024 is the default
    expect(by(DEEPSEEK)?.cache).toEqual({ ...implicit, minTokens: 2048 });
    expect(by(SEED)?.cache).toEqual({ ...implicit, minTokens: 1024 });
    // no features.cache and not a DeepSeek model
    expect(by("mystery-chat-260101")?.cache).toBeUndefined();
    expect(by(EMBED)?.cache).toBeUndefined();
    expect(models.find((m) => m.kind === "image_generation")?.cache).toBeUndefined();
    for (const m of models) expect(validateModelCache(m.cache)).toBeNull();
  });

  it("knows the per-model minimum cacheable prefix", () => {
    expect(cacheMinTokens("deepseek-v4-1-flash-261017")).toBe(128);
    expect(cacheMinTokens("kimi-k3-1-pro-261024")).toBe(256);
    expect(cacheMinTokens("glm-5-2-260617")).toBe(2048);
    expect(cacheMinTokens("glm-5-3-flash-260828")).toBe(8960);
    expect(cacheMinTokens("doubao-seed-2-1-pro-260915")).toBe(1024);
  });

  it("lists the multimodal embedding models with the bundled facts", async () => {
    next = () => ({ status: 200, json: MODELS_BODY });
    const models = await provider().listModels();
    const embed = models.find((m) => m.id === EMBED);
    expect(embed).toMatchObject({
      kind: "embedding",
      embedding: { dimensions: [1024, 2048], defaultDimensions: 2048, maxBatch: 1 },
      parameters: [],
      capabilities: { tools: false, reasoning: false },
    });
    expect(embed?.embedding?.maxInputTokens).toBe(131072);
    const image = models.find((m) => m.kind === "image_generation");
    expect(image).toMatchObject({ contextWindow: 0, maxOutputTokens: 0, parameters: [] });
  });

  it("maps list errors by status and code", async () => {
    const cases: [FakeResponse, string][] = [
      [
        errorJson(401, { code: "AuthenticationError", message: "bad", type: "Unauthorized" }),
        "auth",
      ],
      [
        errorJson(
          429,
          { code: "RateLimitExceeded.EndpointRPMExceeded", message: "slow down" },
          { "retry-after": "2" },
        ),
        "rate_limited",
      ],
      [errorJson(500, { code: "InternalServiceError", message: "boom" }), "server"],
      [{ status: 200, json: { object: "list" } }, "server"],
    ];
    for (const [res, kind] of cases) {
      next = () => res;
      const err = await provider()
        .listModels()
        .catch((e: unknown) => e);
      expect(isModelError(err) && err.kind).toBe(kind);
      if (kind === "rate_limited") expect(isModelError(err) && err.retryAfterMs).toBe(2000);
    }
  });

  it("uses only the org's config when one is passed", async () => {
    next = () => ({ status: 200, json: MODELS_BODY });
    // an org copy without a key: auth, and no request reaches the server
    const before = server.requests.length;
    const err = await provider()
      .listModels({ orgId: "o1", config: { region: "cn-beijing" } })
      .catch((e: unknown) => e);
    expect(isModelError(err) && err.kind).toBe("auth");
    expect(server.requests.length).toBe(before);
    // an invalid config
    const bad = await provider()
      .listModels({ orgId: "o1", config: { apiKey: "k", region: "mars-1" } })
      .catch((e: unknown) => e);
    expect(isModelError(bad) && bad.kind).toBe("invalid_request");
    expect(server.requests.length).toBe(before);
    // the org's key is the one sent
    await provider().listModels({ orgId: "o1", config: { apiKey: "ark-org" } });
    expect(server.requests.at(-1)?.headers.authorization).toBe("Bearer ark-org");
  });

  it("is auth without any key", async () => {
    const err = await createArkProvider({ net: { fetch }, baseUrl: `${server.url}/api/v3` })
      .listModels()
      .catch((e: unknown) => e);
    expect(isModelError(err) && err.kind).toBe("auth");
  });
});

describe("Ark management discovery", () => {
  it("merges running chat endpoints from brokered discovery with the data-plane catalog", async () => {
    const warn = vi.fn();
    const discover = vi.fn(async () => ({
      ok: true as const,
      Result: {
        Items: [
          {
            Id: "ep-20260228102317-zgmls",
            Name: "deepseek-v3.2",
            Status: "Running",
            ModelReference: {
              FoundationModel: { Name: "deepseek-v4-flash-ga", ModelVersion: "260731" },
            },
          },
          {
            Id: "ep-stopped",
            Name: "off",
            Status: "Stopped",
            ModelReference: {
              FoundationModel: { Name: "deepseek-v4-flash-ga", ModelVersion: "260731" },
            },
          },
          {
            Id: "ep-embed",
            Name: "embedding",
            Status: "Running",
            ModelReference: {
              FoundationModel: { Name: "doubao-embedding-vision", ModelVersion: "251215" },
            },
          },
          { Id: "ep-custom", Name: "custom", Status: "Running" },
          {
            Id: "ep-gone-0",
            Name: "gone",
            Status: "Running",
            ModelReference: { FoundationModel: { Name: "retired-model", ModelVersion: "240101" } },
          },
        ],
      },
    }));
    const request = vi.fn(async () => Response.json(MODELS_BODY));
    const provider = createArkProvider({
      apiKey: "inference",
      net: { fetch: request },
      log: { warn },
    });
    const models = await provider.listModels({
      arkDiscovery: { present: true, listEndpoints: discover },
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenCalledTimes(1);
    const ds = models.find((m) => m.id === DEEPSEEK);
    const ep = models.find((m) => m.id === "ep-20260228102317-zgmls");
    expect(ep).toMatchObject({
      displayName: "deepseek-v3.2 (deepseek-v4-flash-ga (260731))",
      kind: "chat",
      contextWindow: ds?.contextWindow,
      maxOutputTokens: ds?.maxOutputTokens,
      capabilities: ds?.capabilities,
    });
    // the endpoint may set its own inference defaults: no declared defaults
    expect(ep?.parameters.map((p) => p.key)).toEqual(ds?.parameters.map((p) => p.key));
    expect(ep?.parameters.some((p) => p.default !== undefined)).toBe(false);
    for (const id of ["ep-stopped", "ep-embed", "ep-custom", "ep-gone-0"]) {
      expect(models.some((m) => m.id === id)).toBe(false);
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("marks both management fields secret, so an org copy starts without the pair", () => {
    // The kernel's secret leaves: wrappers unwrapped, objects expanded, a secret object
    // marking every leaf under it (kernel config/fields.js configFields).
    const WRAPPERS = new Set(["default", "prefault", "optional", "nullable", "readonly", "catch"]);
    const secretLeaves = (schema: z.ZodType, prefix = "", inherited = false): string[] => {
      let node = schema as z.ZodType;
      let meta = z.globalRegistry.get(node);
      while (WRAPPERS.has(node._zod.def.type)) {
        node = (node._zod.def as unknown as { innerType: z.ZodType }).innerType;
        meta ??= z.globalRegistry.get(node);
      }
      const secret = inherited || meta?.secret === true;
      if (node._zod.def.type === "object") {
        const shape = (node._zod.def as unknown as { shape: Record<string, z.ZodType> }).shape;
        return Object.entries(shape).flatMap(([k, v]) =>
          secretLeaves(v, prefix ? `${prefix}.${k}` : k, secret),
        );
      }
      return secret ? [prefix] : [];
    };
    const schema = extension.config?.deployment as z.ZodType;
    const secrets = secretLeaves(schema);
    expect(secrets).toEqual(
      expect.arrayContaining(["apiKey", "management.accessKeyId", "management.secretAccessKey"]),
    );

    // A copy is the platform's override values with every secret leaf removed (kernel
    // platformOverrideValues); an emptied object goes away.
    const platform: Record<string, unknown> = {
      apiKey: "ark-platform",
      region: "cn-shanghai",
      management: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    };
    const copy = structuredClone(platform);
    for (const path of secrets) {
      const [head, leaf] = path.split(".");
      if (head === undefined) continue;
      if (leaf === undefined) {
        delete copy[head];
        continue;
      }
      const obj = copy[head] as Record<string, unknown> | undefined;
      if (obj === undefined) continue;
      delete obj[leaf];
      if (Object.keys(obj).length === 0) delete copy[head];
    }
    expect(copy).toEqual({ region: "cn-shanghai" });
  });
});

it.each(["timeout", "aborted", "server"] as const)(
  "classifies catalog body failure as %s",
  async (kind) => {
    const caller = new AbortController();
    const local = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(local.signal);
    try {
      const netFetch = async () => {
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull() {
                if (kind !== "server") local.abort(new DOMException("expired", "TimeoutError"));
                if (kind === "aborted") caller.abort();
                throw new SyntaxError("interrupted");
              },
            },
            { highWaterMark: 0 },
          ),
        );
      };
      const p = createArkProvider({ apiKey: "fixture", net: { fetch: netFetch } });
      const call = { orgId: "org", signal: caller.signal };
      await expect(p.listModels(call)).rejects.toMatchObject({ kind });
    } finally {
      timeout.mockRestore();
    }
  },
);
