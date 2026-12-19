import {
  configUrlFetch,
  defineExtension,
  type ExtensionNet,
  type Logger,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCallOptions,
  ModelError,
  type ModelProvider,
  secret,
  ui,
} from "@capybara-hq/plugin-sdk";
import type OpenAI from "openai";
import { z } from "zod";
import { embedTexts } from "./embed.js";
import { toModelError } from "./errors.js";
import { generateImages } from "./image.js";
import { listArkModels } from "./list.js";
import { streamChat } from "./map-stream.js";
import { isolatedOpenAI } from "./openai-client.js";

// capybara:allow-module-state a read-only list of region names
const REGIONS = ["cn-beijing", "cn-shanghai"] as const;
type Region = (typeof REGIONS)[number];
const DEFAULT_REGION: Region = "cn-beijing";

/** Ark's data plane of a region. */
const dataPlane = (region: Region) => `https://ark.${region}.volces.com/api/v3`;
/**
 * Deployment config. Every field is overridable by an org (the default).
 * The key is required, so a deployment without one shows the provider as needing configuration
 * rather than as failing to list its models. The platform may leave it empty (the kernel's load
 * gate makes required overridable fields optional for the platform's copy): orgs following the
 * platform then need configuration and are never called, and an org copy brings its own key.
 */
const DeploymentConfig = z.object({
  apiKey: ui(
    secret(
      z
        .string()
        .min(1)
        .meta({
          purpose: {
            zh: "用火山方舟推理密钥验证模型列表查询、对话、向量和图像生成请求。",
            en: "Use the Ark inference API key to authenticate model discovery, chat, embedding, and image requests.",
          },
        }),
    ),
    { label: { zh: "API 密钥", en: "API key" } },
  ),
  region: ui(
    z
      .enum(REGIONS)
      .default(DEFAULT_REGION)
      .meta({
        purpose: {
          zh: "选择处理模型推理和管理请求的火山方舟地域。",
        },
      }),
    { label: { zh: "地域", en: "Region" } },
  ),
});

/** A call's config: the key may be absent (left to the orgs), `auth` before any request. */
const CallConfig = DeploymentConfig.partial({ apiKey: true });

export interface ArkDefaults {
  net: Pick<ExtensionNet, "fetch">;
  apiKey?: string | undefined;
  region?: Region | undefined;
  /** The platform region, read at call time for network scoping. */
  platformRegion?: (() => Region | undefined) | undefined;
  /** The data plane base URL instead of the region's (tests: a fake server). Never from config. */
  baseUrl?: string | undefined;
  /** Stream warnings; `ctx.log` in the extension. */
  log?: Pick<Logger, "warn"> | undefined;
}

interface Resolved {
  apiKey: string;
  baseUrl: string;
}

/**
 * The key and data plane of this call. The config is resolved as a whole: with a per-call config
 * (the kernel always passes the org's effective one) only its values count, so a missing key is
 * `auth` before any request and the setup key is never sent for an org; the setup defaults serve
 * only a call without one (the conformance suite).
 */
function resolve(defaults: ArkDefaults, config: unknown): Resolved {
  let apiKey: string | undefined;
  let region: Region;
  if (config === undefined) {
    apiKey = defaults.apiKey;
    region = defaults.region ?? DEFAULT_REGION;
  } else {
    const parsed = CallConfig.safeParse(config);
    if (!parsed.success) {
      throw new ModelError("invalid_request", "Ark: the extension config is invalid");
    }
    apiKey = parsed.data.apiKey;
    region = parsed.data.region;
  }
  if (apiKey === undefined || apiKey === "") {
    throw new ModelError("auth", "Ark: no API key is configured");
  }
  return {
    apiKey,
    baseUrl: (defaults.baseUrl ?? dataPlane(region)).replace(/\/+$/, ""),
  };
}

/**
 * model-provider@2 for Volcengine Ark: the list from the data plane's `/models`, chat on its Chat
 * Completions API (the official `openai` SDK), text embeddings on `/embeddings/multimodal`,
 * Seedream images on `/images/generations`. No process state: everything is built per call
 * because the key and region can differ per org.
 */
export function createArkProvider(defaults: ArkDefaults): ModelProvider {
  const platformRegion = () =>
    (defaults.platformRegion ?? (() => defaults.region))() ?? DEFAULT_REGION;
  const platformDataPlane = () => defaults.baseUrl ?? dataPlane(platformRegion());
  return {
    async listModels(opts?: ModelCallOptions & { signal?: AbortSignal }) {
      const signal = opts?.signal;
      if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
      const { apiKey, baseUrl } = resolve(defaults, opts?.config);
      const http = configUrlFetch(defaults.net, {
        url: baseUrl,
        platform: platformDataPlane(),
        orgId: opts?.orgId,
      });
      return listArkModels(baseUrl, apiKey, http, signal);
    },
    async *stream(req, opts) {
      let client: OpenAI;
      try {
        const { apiKey, baseUrl } = resolve(defaults, opts.config);
        // No OPENAI_* env var is read (isolatedOpenAI): never send a host value to Ark
        client = isolatedOpenAI({
          baseURL: baseUrl,
          apiKey,
          fetch: configUrlFetch(defaults.net, {
            url: baseUrl,
            platform: platformDataPlane(),
            orgId: opts.orgId,
          }),
          // Retries belong to the kernel's degradation ladder
          maxRetries: 0,
        });
      } catch (e) {
        throw toModelError(e, opts.signal);
      }
      yield* streamChat(
        client,
        req,
        opts.signal,
        (msg, fields) => defaults.log?.warn(msg, fields),
        opts.orgId !== undefined ? { orgId: opts.orgId } : {},
      );
    },
    async embed(req, opts) {
      const { apiKey, baseUrl } = resolve(defaults, opts.config);
      const http = configUrlFetch(defaults.net, {
        url: baseUrl,
        platform: platformDataPlane(),
        orgId: opts.orgId,
      });
      return embedTexts(baseUrl, apiKey, req, opts.signal, http);
    },
    async generateImage(req, opts) {
      const { apiKey, baseUrl } = resolve(defaults, opts.config);
      const http = configUrlFetch(defaults.net, {
        url: baseUrl,
        platform: platformDataPlane(),
        orgId: opts.orgId,
      });
      return generateImages(baseUrl, apiKey, req, opts.signal, http);
    },
  };
}

/** Volcengine Ark model provider plugin: chat (thinking, encrypted replay), embeddings, images. */
export default defineExtension({
  name: "ark",
  version: "0.1.0-rc.21",
  sdk: "^0.1.0-rc.130",
  // The model provider contract currently requires server full access.
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        zh: "为智能体提供火山方舟模型，流式处理对话、生成文本向量和图片。",
        en: "Provide Volcengine Ark models to agents for streaming chat, text embeddings, and image generation.",
      },
    },
  ],
  permissions: {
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
        covers: ["ark.cn-beijing.volces.com", "ark.cn-shanghai.volces.com"],
        purpose: {
          zh: "连接所选地域的火山方舟推理接口，列出模型并发送对话、向量和图像请求。",
          en: "Connect to the selected region’s Ark inference API to list models and send chat, embedding, and image requests.",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    // Lenient: the platform's config may lack the (overridable) key
    const platform = () => {
      const cfg = CallConfig.safeParse(ctx.config ?? {});
      return cfg.success ? cfg.data : undefined;
    };
    const cfg = platform();
    ctx.provide(
      MODEL_PROVIDER_EXTENSION_POINT_V2,
      createArkProvider({
        apiKey: cfg?.apiKey,
        region: cfg?.region,
        platformRegion: () => platform()?.region,
        log: ctx.log,
        net: ctx.net,
      }),
    );
  },
});
