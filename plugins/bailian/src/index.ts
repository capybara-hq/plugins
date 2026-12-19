import {
  defineExtension,
  type ExtensionNet,
  type Logger,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCallOptions,
  ModelError,
  type ModelProvider,
} from "@capybara-hq/plugin-sdk";
import {
  type BailianDefaults,
  CallConfig,
  DeploymentConfig,
  PublicConfig,
  resolveTarget,
  type Target,
} from "./config.js";
import { embedTexts } from "./embed.js";
import { toModelError } from "./errors.js";
import { generateBailianImage, type PollTiming } from "./image.js";
import { type Endpoint, endpointOf, findModel, listBailianModels } from "./list.js";
import { streamGeneration } from "./map-stream.js";
import { ENDPOINT_CACHE_TTL_SECONDS, IMAGE_POLL_INITIAL_MS, IMAGE_POLL_MAX_MS } from "./tables.js";

export { type BailianDefaults, baseUrlFor } from "./config.js";

/** The ctx.kv subset the provider uses. */
export interface Kv {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts: { ttlSeconds: number }): Promise<void>;
}

export interface BailianDeps {
  /** Caches each model's generation endpoint (optional: without it every call looks it up). */
  kv?: Kv | undefined;
  /** listModels warns about embedding models missing from the bundled table. */
  log?: Pick<Logger, "warn"> | undefined;
  /** Image task polling (tests shorten it); defaults 1 s doubling to 5 s. */
  imagePoll?: PollTiming | undefined;
}

/**
 * The native endpoint of a model (vision → multimodal-generation, else text-generation), from its
 * list entry; cached per origin and model in kv. A model the list does not know is invalid_request.
 */
async function endpointFor(
  t: Target,
  model: string,
  deps: BailianDeps,
  signal: AbortSignal,
): Promise<Endpoint> {
  const key = `endpoint:v1:${t.baseUrl}:${model}`;
  // kv is only a cache: a failing kv (Redis trouble) counts as a miss and never fails the call
  let warned = false;
  const kvFailed = (op: string, e: unknown) => {
    if (warned) return;
    warned = true;
    deps.log?.warn("bailian: endpoint cache unavailable, looking the model up", {
      op,
      error: e instanceof Error ? e.message : String(e),
    });
  };
  let cached: string | null | undefined;
  try {
    cached = await deps.kv?.get(key);
  } catch (e) {
    kvFailed("get", e);
  }
  if (cached === "text" || cached === "multimodal") return cached;
  const raw = await findModel(t, model, signal);
  if (raw === null) {
    throw new ModelError("invalid_request", `Bailian: model "${model}" is not in the model list`);
  }
  const endpoint = endpointOf(raw);
  try {
    await deps.kv?.set(key, endpoint, { ttlSeconds: ENDPOINT_CACHE_TTL_SECONDS });
  } catch (e) {
    kvFailed("set", e);
  }
  return endpoint;
}

/**
 * model-provider@2 for Alibaba Cloud Model Studio on DashScope's native API (fetch, no vendor SDK,
 * no retries). No process state: the key and origin are resolved per call because they can differ
 * per organization.
 */
export function createBailianProvider(
  defaults: BailianDefaults & { net: Pick<ExtensionNet, "fetch"> },
  deps: BailianDeps = {},
): ModelProvider {
  return {
    async listModels(opts?: ModelCallOptions & { signal?: AbortSignal }) {
      const signal = opts?.signal;
      if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
      const t = resolveTarget(
        defaults,
        opts?.config,
        defaults.net,
        opts?.orgId,
        opts?.credentialPresent,
      );
      try {
        return await listBailianModels(t, deps.log, signal);
      } catch (e) {
        throw toModelError(e, signal);
      }
    },
    async *stream(req, opts) {
      let t: Target;
      let endpoint: Endpoint;
      try {
        if (opts.signal.aborted) throw new ModelError("aborted", "Request aborted");
        t = resolveTarget(defaults, opts.config, defaults.net, opts.orgId, opts.credentialPresent);
        endpoint = await endpointFor(t, req.model, deps, opts.signal);
      } catch (e) {
        throw toModelError(e, opts.signal);
      }
      yield* streamGeneration(t, req, endpoint, opts.signal);
    },
    async embed(req, opts) {
      try {
        if (opts.signal.aborted) throw new ModelError("aborted", "Request aborted");
        return await embedTexts(
          resolveTarget(defaults, opts.config, defaults.net, opts.orgId, opts.credentialPresent),
          req,
          opts.signal,
        );
      } catch (e) {
        throw toModelError(e, opts.signal);
      }
    },
    async generateImage(req, opts) {
      try {
        if (opts.signal.aborted) throw new ModelError("aborted", "Request aborted");
        return await generateBailianImage(
          resolveTarget(defaults, opts.config, defaults.net, opts.orgId, opts.credentialPresent),
          req,
          {
            signal: opts.signal,
            poll: deps.imagePoll ?? { initialMs: IMAGE_POLL_INITIAL_MS, maxMs: IMAGE_POLL_MAX_MS },
            downloadOrigins: defaults.downloadOrigins ?? [],
          },
        );
      } catch (e) {
        throw toModelError(e, opts.signal);
      }
    },
  };
}

/** Alibaba Cloud Model Studio (Bailian) model provider plugin. */
export default defineExtension({
  name: "bailian",
  version: "0.1.0-rc.22",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        zh: "为智能体提供百炼模型，流式处理对话、生成文本向量和图片。",
        en: "Provide Bailian models to agents for streaming chat, text embeddings, and image generation.",
      },
    },
  ],
  permissions: {
    credentialPlacements: [
      {
        id: "catalog",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.listModels",
        destination: { kind: "vendor-region", profile: "bailian-v1" },
        method: "GET",
        pathPrefix: "/models",
        placement: { kind: "bearer" },
        purpose: { en: "List available models", zh: "列出可用模型" },
      },
      {
        id: "stream-model",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.stream",
        destination: { kind: "vendor-region", profile: "bailian-v1" },
        method: "GET",
        pathPrefix: "/models",
        placement: { kind: "bearer" },
        purpose: { en: "Check the selected model before streaming", zh: "流式回复前查询所选模型" },
      },
      {
        id: "text",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.stream",
        destination: { kind: "vendor-region", profile: "bailian-v1" },
        method: "POST",
        pathPrefix: "/services/aigc/text-generation/generation",
        placement: { kind: "bearer" },
        purpose: { en: "Stream text replies", zh: "流式接收文本回复" },
      },
      {
        id: "multimodal",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.stream",
        destination: { kind: "vendor-region", profile: "bailian-v1" },
        method: "POST",
        pathPrefix: "/services/aigc/multimodal-generation/generation",
        placement: { kind: "bearer" },
        purpose: { en: "Stream multimodal replies", zh: "流式接收多模态回复" },
      },
      {
        id: "embed",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.embed",
        destination: { kind: "vendor-region", profile: "bailian-v1" },
        method: "POST",
        pathPrefix: "/services/embeddings/text-embedding/text-embedding",
        placement: { kind: "bearer" },
        purpose: { en: "Embed text", zh: "生成文本向量" },
      },
      {
        id: "image",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.generateImage",
        destination: { kind: "vendor-region", profile: "bailian-v1" },
        method: "POST",
        pathPrefix: "/services/aigc/multimodal-generation/generation",
        placement: { kind: "bearer" },
        purpose: { en: "Generate images", zh: "生成图片" },
      },
      {
        id: "submit",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.generateImage",
        destination: { kind: "vendor-region", profile: "bailian-v1" },
        method: "POST",
        pathPrefix: "/services/aigc/text2image/image-synthesis",
        placement: { kind: "bearer" },
        purpose: { en: "Submit image generation tasks", zh: "提交图片生成任务" },
      },
      {
        id: "poll",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.generateImage",
        destination: { kind: "vendor-region", profile: "bailian-v1" },
        method: "GET",
        pathPrefix: "/tasks",
        placement: { kind: "bearer" },
        purpose: { en: "Read image task results", zh: "查询图片任务结果" },
      },
    ],
    kv: {
      purpose: {
        en: "Cache whether a Bailian model uses the text or multimodal generation endpoint for 24 hours to avoid repeated model-list requests.",
        zh: "缓存百炼模型应使用文本还是多模态生成端点的判断结果，保留 24 小时，减少重复请求模型列表。",
      },
    },
    net: {
      privateEndpoints: [
        {
          alias: "llm-gateway",
          purpose: {
            zh: "在平台把模型接口地址配置为内网网关时，经运维方配置的 llm-gateway 端点别名访问它。",
            en: "Reach the model API through the operator's llm-gateway alias when the platform points its base URL at a private gateway.",
          },
        },
      ],
    },
    network: [
      {
        covers: [
          "dashscope.aliyuncs.com",
          "dashscope-us.aliyuncs.com",
          "cn-beijing.maas.aliyuncs.com",
          "ap-southeast-1.maas.aliyuncs.com",
          "cn-hongkong.maas.aliyuncs.com",
          "ap-northeast-1.maas.aliyuncs.com",
          "eu-central-1.maas.aliyuncs.com",
        ],
        purpose: {
          zh: "连接百炼的共享接口或指定业务空间的地域接口，查询模型并发送推理请求。",
          en: "Connect to the shared Bailian API or the configured workspace’s regional API to list models and send inference requests.",
        },
      },
      {
        covers: [
          "oss-cn-beijing.aliyuncs.com",
          "oss-us-east-1.aliyuncs.com",
          "oss-ap-southeast-1.aliyuncs.com",
          "oss-cn-hongkong.aliyuncs.com",
          "oss-ap-northeast-1.aliyuncs.com",
          "oss-eu-central-1.aliyuncs.com",
          "oss-accelerate.aliyuncs.com",
        ],
        purpose: {
          zh: "通过百炼返回的签名链接从阿里云对象存储下载生成的图片。",
          en: "Download generated images from Alibaba Cloud object storage using the signed URLs returned by Bailian.",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const configReference = ctx.secrets?.configReference;
    // Lenient: the platform's config may lack the (overridable) key
    const platform = (): Pick<BailianDefaults, "apiKey" | "region" | "workspaceId"> => {
      const cfg = (configReference ? PublicConfig : CallConfig).safeParse(ctx.config ?? {});
      return cfg.success ? cfg.data : {};
    };
    const cfg = platform();
    ctx.provide(
      MODEL_PROVIDER_EXTENSION_POINT_V2,
      createBailianProvider(
        {
          net: ctx.net,
          configReference,
          apiKey: configReference ? undefined : cfg.apiKey,
          region: cfg.region,
          workspaceId: cfg.workspaceId,
          platform,
        },
        {
          get kv() {
            return ctx.kv;
          },
          log: ctx.log,
        },
      ),
    );
  },
});
