import {
  configJsonSchema,
  isModelError,
  type ModelProvider,
  type ModelRequest,
} from "@capybara-hq/plugin-sdk";
import { startFakeModelServer } from "@capybara-hq/testing";
import { describe, expect, it } from "vitest";
import { DeploymentConfig, resolveTarget } from "../src/config.js";
import { errorFromResponse } from "../src/errors.js";
import plugin, { baseUrlFor, createBailianProvider } from "../src/index.js";
import { bailianRoutes } from "./fixtures.js";

const req: ModelRequest = {
  model: "qwen-flash",
  system: [],
  messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
  tools: [],
  maxOutputTokens: 256,
  params: {},
};

const kindOf = (e: unknown) => (isModelError(e) ? e.kind : `not a ModelError: ${String(e)}`);

async function drain(it: AsyncIterable<unknown>) {
  try {
    for await (const _ of it) {
      // drain
    }
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("base URL", () => {
  it("workspace hosts per region, the US host without a workspace", () => {
    expect(baseUrlFor("cn-beijing", "ws-abc123")).toBe(
      "https://ws-abc123.cn-beijing.maas.aliyuncs.com",
    );
    expect(baseUrlFor("ap-southeast-1", "ws1")).toBe(
      "https://ws1.ap-southeast-1.maas.aliyuncs.com",
    );
    expect(baseUrlFor("us-east-1", undefined)).toBe("https://dashscope-us.aliyuncs.com");
    expect(baseUrlFor("us-east-1", "ws1")).toBe("https://dashscope-us.aliyuncs.com");
  });

  it("Beijing without a workspace uses the shared domain (verified live 2026-11-08)", () => {
    expect(baseUrlFor("cn-beijing", undefined)).toBe("https://dashscope.aliyuncs.com");
  });

  it("other regions require the workspace id", () => {
    for (const region of [
      "ap-southeast-1",
      "cn-hongkong",
      "ap-northeast-1",
      "eu-central-1",
    ] as const) {
      let err: unknown;
      try {
        baseUrlFor(region, undefined);
      } catch (e) {
        err = e;
      }
      expect(kindOf(err)).toBe("invalid_request");
      expect((err as Error).message).toContain(`workspaceId is required for ${region}`);
    }
  });
});

describe("empty fields", () => {
  it("an empty apiKey in an org config is auth, with the setup key present and nothing sent", async () => {
    const server = await startFakeModelServer(bailianRoutes());
    const provider = createBailianProvider({
      net: { fetch },
      apiKey: "sk-platform",
      baseUrl: server.url,
    });
    for (const apiKey of ["", "  "]) {
      const err = await provider
        .listModels({ orgId: "o1", config: { apiKey, region: "cn-beijing" } })
        .catch((e: unknown) => e);
      expect(kindOf(err)).toBe("auth");
    }
    expect(server.requests).toHaveLength(0);
    await server.stop();
  });

  it("an empty workspaceId is absent", () => {
    expect(
      resolveTarget({}, { apiKey: "k", region: "cn-beijing", workspaceId: "" }, { fetch }).baseUrl,
    ).toBe("https://dashscope.aliyuncs.com");
    let err: unknown;
    try {
      resolveTarget({}, { apiKey: "k", region: "eu-central-1", workspaceId: "" }, { fetch });
    } catch (e) {
      err = e;
    }
    expect(kindOf(err)).toBe("invalid_request");
    expect((err as Error).message).toContain("workspaceId is required for eu-central-1");
  });
});

describe("error bodies", () => {
  it("an HTTP 400 with an SSE body (the live max_tokens shape) is read from its data line", async () => {
    const body =
      "event:error\n" +
      'data:{"code":"InvalidParameter","message":"<400> InternalError.Algo.InvalidParameter: Range of input length should be [1, 30720]","request_id":"r"}\n\n';
    const err = await errorFromResponse(
      new Response(body, { status: 400, headers: { "content-type": "text/event-stream" } }),
    );
    expect(err.kind).toBe("context_overflow");
    const plain = await errorFromResponse(
      new Response(body.replace("Range of input length", "Range of max_tokens"), {
        status: 400,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    expect(plain.kind).toBe("invalid_request");
    expect(plain.message).toContain("InvalidParameter");
  });
});

describe("per-call config", () => {
  it("no key anywhere is auth before any request", async () => {
    const server = await startFakeModelServer(bailianRoutes());
    const provider = createBailianProvider({ net: { fetch }, baseUrl: server.url });
    expect(kindOf(await provider.listModels().catch((e: unknown) => e))).toBe("auth");
    expect(
      kindOf(await drain(provider.stream(req, { signal: new AbortController().signal }))),
    ).toBe("auth");
    const embedErr = await provider
      .embed?.(
        { model: "text-embedding-v4", input: ["a"] },
        { signal: new AbortController().signal },
      )
      .catch((e: unknown) => e);
    expect(kindOf(embedErr)).toBe("auth");
    expect(server.requests).toHaveLength(0);
    await server.stop();
  });

  it("an org config without a key is auth even when the setup has a key; nothing is sent", async () => {
    const server = await startFakeModelServer(bailianRoutes());
    const provider = createBailianProvider({
      net: { fetch },
      apiKey: "sk-platform",
      baseUrl: server.url,
    });
    const org = { region: "ap-southeast-1", workspaceId: "org-ws" };
    expect(
      kindOf(await provider.listModels({ orgId: "o1", config: org }).catch((e: unknown) => e)),
    ).toBe("auth");
    expect(
      kindOf(
        await drain(
          provider.stream(req, { signal: new AbortController().signal, orgId: "o1", config: org }),
        ),
      ),
    ).toBe("auth");
    const embedErr = await provider
      .embed?.(
        { model: "text-embedding-v4", input: ["a"] },
        { signal: new AbortController().signal, orgId: "o1", config: org },
      )
      .catch((e: unknown) => e);
    expect(kindOf(embedErr)).toBe("auth");
    expect(server.requests).toHaveLength(0);
    await server.stop();
  });

  it("the org's key is the one sent", async () => {
    const server = await startFakeModelServer(bailianRoutes());
    const provider = createBailianProvider({
      net: { fetch },
      apiKey: "sk-platform",
      baseUrl: server.url,
    });
    const config = { apiKey: "sk-org", region: "cn-beijing" };
    await provider.listModels({ orgId: "o1", config });
    expect(
      await drain(
        provider.stream(req, { signal: new AbortController().signal, orgId: "o1", config }),
      ),
    ).toBe(undefined);
    await provider.embed?.(
      { model: "text-embedding-v4", input: ["a"] },
      { signal: new AbortController().signal, orgId: "o1", config },
    );
    expect(server.requests.length).toBeGreaterThan(2);
    for (const r of server.requests) expect(r.headers.authorization).toBe("Bearer sk-org");
    await server.stop();
  });

  it("the org's region without a workspace is the documented error, not the setup's workspace", async () => {
    const server = await startFakeModelServer(bailianRoutes());
    const provider = createBailianProvider({
      net: { fetch },
      apiKey: "sk-platform",
      region: "cn-hongkong",
      workspaceId: "platform-ws",
    });
    const err = await provider
      .listModels({ orgId: "o1", config: { apiKey: "sk-org", region: "eu-central-1" } })
      .catch((e: unknown) => e);
    expect(kindOf(err)).toBe("invalid_request");
    expect((err as Error).message).toContain("workspaceId is required for eu-central-1");
    await server.stop();
  });

  it("an invalid config is invalid_request", async () => {
    const provider = createBailianProvider({ net: { fetch }, apiKey: "sk-platform" });
    for (const config of [
      { apiKey: "sk-org", region: "mars-1" },
      // a workspace id that would change the host
      { apiKey: "sk-org", workspaceId: "evil.example.com/x" },
    ]) {
      const err = await provider.listModels({ orgId: "o1", config }).catch((e: unknown) => e);
      expect(kindOf(err)).toBe("invalid_request");
    }
  });
});

describe("extension", () => {
  it("setup tolerates a platform config without a key", () => {
    const provided: unknown[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: a minimal ctx for setup
    const ctx: any = {
      config: {},
      kv: { get: async () => null, set: async () => {} },
      log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
      provide: (_point: string, impl: unknown) => provided.push(impl),
    };
    plugin.setup(ctx);
    expect(provided).toHaveLength(1);
  });

  it("declares the overridable config fields with labels", () => {
    expect(plugin.name).toBe("bailian");
    expect(plugin.provides).toEqual(["model-provider@2"]);
    const hosts = plugin.permissions?.network ?? [];
    expect(hosts).toContain("dashscope.aliyuncs.com");
    expect(hosts).toContain("dashscope-us.aliyuncs.com");
    expect(hosts.some((host) => host.endsWith(".maas.aliyuncs.com"))).toBe(false);
  });
});

it("brokers the selected workspace and restricts the list and stream queries", async () => {
  const server = await startFakeModelServer(bailianRoutes());
  try {
    const sent: unknown[] = [];
    let provider!: ModelProvider;
    const config = {
      region: "eu-central-1",
      workspaceId: "ws-1",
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
        fetch(url: string, init: RequestInit, opts: { secretRef?: string }) {
          sent.push([
            url,
            new Headers(init.headers).get("authorization"),
            opts.secretRef,
            init.redirect,
          ]);
          const u = new URL(url);
          return fetch(server.url + u.pathname + u.search, init);
        },
      },
    } as never);
    const call = {
      config,
      credentialPresent: { apiKey: true },
      signal: new AbortController().signal,
    };
    await provider.listModels(call);
    expect(await drain(provider.stream(req, call))).toBeUndefined();
    await provider.embed?.({ model: "text-embedding-v4", input: ["hello"], dimensions: 512 }, call);
    await expect(
      provider.listModels({
        config: { region: "cn-beijing" },
        credentialPresent: { apiKey: false },
      }),
    ).rejects.toMatchObject({ kind: "auth" });
    const base = "https://ws-1.eu-central-1.maas.aliyuncs.com/api/v1";
    const list = (page: number) =>
      `${base}/models?page_no=${page}&page_size=200&supports=inference&language=zh-CN`;
    expect(sent).toEqual([
      [list(1), null, "catalog", "error"],
      [list(2), null, "catalog", "error"],
      [`${list(1)}&model=qwen-flash`, null, "stream-model", "error"],
      [`${base}/services/aigc/text-generation/generation`, null, "text", "error"],
      [`${base}/services/embeddings/text-embedding/text-embedding`, null, "embed", "error"],
    ]);
  } finally {
    await server.stop();
  }
});

it("excludes punycode workspace labels and emits no pattern", () => {
  expect(DeploymentConfig.safeParse({ apiKey: "fixture", workspaceId: "xn--ws" }).success).toBe(
    false,
  );
  expect(JSON.stringify(configJsonSchema(DeploymentConfig))).not.toContain('"pattern"');
});

it("rejects uppercase workspace IDs at configuration time", () => {
  const result = DeploymentConfig.safeParse({ apiKey: "fixture", workspaceId: "WS-1" });
  expect(result.success).toBe(false);
  expect(result.error?.issues).toContainEqual(
    expect.objectContaining({
      path: ["workspaceId"],
      message: expect.stringContaining("lowercase"),
    }),
  );
});

it.each(["ws-", "ab--ws"])("rejects reserved workspace label %s", (workspaceId) => {
  expect(DeploymentConfig.safeParse({ apiKey: "fixture", workspaceId }).success).toBe(false);
});

it("refuses a null Bailian region", () => {
  expect(DeploymentConfig.safeParse({ apiKey: "fixture", region: null }).success).toBe(false);
});
