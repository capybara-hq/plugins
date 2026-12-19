import {
  configUrlFetch,
  defineExtension,
  type ExtensionContext,
  type ExtensionNet,
  isModelError,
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
import { listEndpoints, type Management } from "./endpoints.js";
import { toModelError } from "./errors.js";
import { generateImages } from "./image.js";
import { listArkModels, withEndpoints } from "./list.js";
import { streamChat } from "./map-stream.js";
import { isolatedOpenAI } from "./openai-client.js";

// capybara:allow-module-state a read-only list of region names
const REGIONS = ["cn-beijing", "cn-shanghai"] as const;
type Region = (typeof REGIONS)[number];
const DEFAULT_REGION: Region = "cn-beijing";

/** Ark's data plane of a region. */
const dataPlane = (region: Region) => `https://ark.${region}.volces.com/api/v3`;
/** Ark's control plane (OpenAPI, AK/SK) of a region. */
const controlPlane = (region: Region) => `https://ark.${region}.volcengineapi.com`;

/**
 * Deployment config. Every field is overridable by an org (the default).
 * The key is required, so a deployment without one shows the provider as needing configuration
 * rather than as failing to list its models. The platform may leave it empty (the kernel's load
 * gate makes required overridable fields optional for the platform's copy): orgs following the
 * platform then need configuration and are never called, and an org copy brings its own key.
 *
 * The inference key lists the models itself (`GET /api/v3/models`, live 2026-11-08). The optional
 * `management` AK/SK only adds the account's inference endpoints (`ep-…`, control-plane
 * ListEndpoints; ArkReadOnlyAccess is enough). It moves with `region` and `apiKey` as one org
 * override, so a platform AK/SK never signs a request for an org's config.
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
          en: "Choose the Ark region that handles model inference and management requests.",
        },
      }),
    { label: { zh: "地域", en: "Region" } },
  ),
  management: ui(
    z
      .object({
        // secret too: a new org copy then starts without either field (the kernel removes the
        // secret leaves of a copy), not with the platform's AK and no SK
        accessKeyId: ui(
          secret(
            z
              .string()
              .min(1)
              .meta({
                purpose: {
                  zh: "在火山方舟管理请求中标识用于查询推理接入点的账号密钥。",
                  en: "Identify the account credential used to list inference endpoints in the Ark management API.",
                },
              }),
          ),
          {
            label: { zh: "Access Key ID", en: "Access key ID" },
          },
        ),
        secretAccessKey: ui(
          secret(
            z
              .string()
              .min(1)
              .meta({
                purpose: {
                  zh: "为查询火山方舟推理接入点的管理请求签名。",
                  en: "Sign Ark management requests that list the account’s inference endpoints.",
                },
              }),
          ),
          {
            label: { zh: "Secret Access Key", en: "Secret access key" },
          },
        ),
      })
      .optional(),
    {
      label: {
        zh: "管理密钥（可选，用于列出推理接入点）",
        en: "Management keys (optional, lists inference endpoints)",
      },
      advanced: true,
    },
  ),
});

/** A call's config: the key may be absent (left to the orgs), `auth` before any request. */
const CallConfig = DeploymentConfig.partial({ apiKey: true });
const PublicConfig = DeploymentConfig.omit({ apiKey: true });

export interface ArkDefaults {
  configReference?: ExtensionContext["secrets"]["configReference"];
  net: Pick<ExtensionNet, "fetch">;
  apiKey?: string | undefined;
  region?: Region | undefined;
  /** The platform region, read at call time for network scoping. */
  platformRegion?: (() => Region | undefined) | undefined;
  management?: Management | undefined;
  /** The data plane base URL instead of the region's (tests: a fake server). Never from config. */
  baseUrl?: string | undefined;
  /** The control plane URL instead of the region's (tests: a fake server). Never from config. */
  controlPlaneUrl?: string | undefined;
  /** Warnings (an endpoint skipped, ListEndpoints failed); `ctx.log` in the extension. */
  log?: Pick<Logger, "warn"> | undefined;
  /** The signing clock (tests). */
  now?: () => Date;
}

interface Resolved {
  apiKey: string | undefined;
  baseUrl: string;
  region: Region;
  management: Management | undefined;
}

/**
 * The key and data plane of this call. The config is resolved as a whole: with a per-call config
 * (the kernel always passes the org's effective one) only its values count, so a missing key is
 * `auth` before any request and the setup key is never sent for an org; the setup defaults serve
 * only a call without one (the conformance suite).
 */
function resolve(defaults: ArkDefaults, opts: ModelCallOptions | undefined): Resolved {
  const config = opts?.config;
  const reference = defaults.configReference;
  let apiKey: string | undefined;
  let region: Region;
  let management: Management | undefined;
  if (config === undefined) {
    apiKey = reference ? undefined : defaults.apiKey;
    region = defaults.region ?? DEFAULT_REGION;
    management = defaults.management;
  } else {
    const parsed = (reference ? PublicConfig : CallConfig).safeParse(config);
    if (!parsed.success) {
      throw new ModelError("invalid_request", "Ark: the extension config is invalid");
    }
    const cfg: z.infer<typeof CallConfig> = parsed.data;
    if (!reference) apiKey = cfg.apiKey;
    region = parsed.data.region;
    management = parsed.data.management;
  }
  if (reference ? !opts?.credentialPresent?.apiKey : !apiKey) {
    throw new ModelError("auth", "Ark: no API key is configured");
  }
  return {
    apiKey,
    baseUrl: (defaults.baseUrl ?? dataPlane(region)).replace(/\/+$/, ""),
    region,
    management,
  };
}

/**
 * model-provider@2 for Volcengine Ark: the list from the data plane's `/models`, chat on its Chat
 * Completions API (the official `openai` SDK), text embeddings on `/embeddings/multimodal`,
 * Seedream images on `/images/generations`. No process state: everything is built per call
 * because the key and region can differ per org.
 */
export function createArkProvider(defaults: ArkDefaults): ModelProvider {
  const reference = defaults.configReference;
  const net = (id: "catalog" | "chat" | "embed" | "image"): Pick<ExtensionNet, "fetch"> =>
    reference
      ? {
          async fetch(url, init, options) {
            return defaults.net.fetch(url, init, { ...options, secretRef: await reference(id) });
          },
        }
      : defaults.net;
  const platformRegion = () =>
    (defaults.platformRegion ?? (() => defaults.region))() ?? DEFAULT_REGION;
  const platformDataPlane = () => defaults.baseUrl ?? dataPlane(platformRegion());
  return {
    async listModels(opts?: ModelCallOptions & { signal?: AbortSignal }) {
      const signal = opts?.signal;
      if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
      const { apiKey, baseUrl, region, management } = resolve(defaults, opts);
      const http = configUrlFetch(net("catalog"), {
        url: baseUrl,
        platform: platformDataPlane(),
        orgId: opts?.orgId,
      });
      const catalog = await listArkModels(baseUrl, apiKey, http, signal);
      if (management === undefined) return catalog.models;
      const warn = (msg: string, fields?: Record<string, unknown>) =>
        defaults.log?.warn(msg, { ...fields, ...(opts?.orgId ? { orgId: opts.orgId } : {}) });
      try {
        const url = defaults.controlPlaneUrl ?? controlPlane(region);
        const controlHttp = configUrlFetch(defaults.net, {
          url,
          platform: defaults.controlPlaneUrl ?? controlPlane(platformRegion()),
          orgId: opts?.orgId,
        });
        const endpoints = await listEndpoints(
          url,
          region,
          management,
          controlHttp,
          defaults.now,
          signal,
        );
        return withEndpoints(catalog, endpoints, warn);
      } catch (e) {
        if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
        // The models stay usable without the endpoints
        warn("ark: listing inference endpoints failed; listing the models only", {
          kind: isModelError(e) ? e.kind : "server",
          error: e instanceof Error ? e.message : String(e),
        });
        return catalog.models;
      }
    },
    async *stream(req, opts) {
      let client: OpenAI;
      try {
        const { apiKey, baseUrl } = resolve(defaults, opts);
        // No OPENAI_* env var is read (isolatedOpenAI): never send a host value to Ark
        client = isolatedOpenAI({
          baseURL: baseUrl,
          apiKey: apiKey ?? "unused",
          ...(apiKey === undefined && { defaultHeaders: { Authorization: null } }),
          fetch: configUrlFetch(net("chat"), {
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
      const { apiKey, baseUrl } = resolve(defaults, opts);
      const http = configUrlFetch(net("embed"), {
        url: baseUrl,
        platform: platformDataPlane(),
        orgId: opts.orgId,
      });
      return embedTexts(baseUrl, apiKey, req, opts.signal, http);
    },
    async generateImage(req, opts) {
      const { apiKey, baseUrl } = resolve(defaults, opts);
      const http = configUrlFetch(net("image"), {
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
    setupChecks: [
      {
        value: "ark-endpoints",
        purpose: {
          en: "Explain when Ark can discover inference endpoints with management keys.",
          zh: "说明方舟在什么情况下可以使用管理密钥发现推理接入点。",
        },
      },
    ],
    credentialPlacements: [
      {
        id: "catalog",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.listModels",
        destination: { kind: "vendor-region", profile: "ark-v1" },
        method: "GET",
        pathPrefix: "/models",
        placement: { kind: "bearer" },
        purpose: { en: "List available models", zh: "列出可用模型" },
      },
      {
        id: "chat",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.stream",
        destination: { kind: "vendor-region", profile: "ark-v1" },
        method: "POST",
        pathPrefix: "/chat/completions",
        placement: { kind: "bearer" },
        purpose: { en: "Stream chat replies", zh: "流式接收对话回复" },
      },
      {
        id: "embed",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.embed",
        destination: { kind: "vendor-region", profile: "ark-v1" },
        method: "POST",
        pathPrefix: "/embeddings/multimodal",
        placement: { kind: "bearer" },
        purpose: { en: "Embed text", zh: "生成文本向量" },
      },
      {
        id: "image",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.generateImage",
        destination: { kind: "vendor-region", profile: "ark-v1" },
        method: "POST",
        pathPrefix: "/images/generations",
        placement: { kind: "bearer" },
        purpose: { en: "Generate images", zh: "生成图片" },
      },
    ],
    net: {
      privateEndpoints: [
        {
          alias: "llm-gateway",
          purpose: {
            zh: "在平台把模型接口地址配置为内网网关时，经运维方配置的 llm-gateway 端点别名访问它。",
            en: "Reach the model API through the operator's llm-gateway alias when the platform points its base URL at a private gateway.",
          },
        },
        {
          alias: "llm-gateway-control",
          purpose: {
            zh: "在平台把管理接口地址配置为内网网关时，经运维方配置的 llm-gateway-control 端点别名访问火山方舟控制面以列出推理接入点。",
            en: "Reach the Ark control plane through the operator's llm-gateway-control alias when the platform points its control plane URL at a private gateway to list inference endpoints.",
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
      {
        covers: ["ark.cn-beijing.volcengineapi.com", "ark.cn-shanghai.volcengineapi.com"],
        purpose: {
          zh: "连接所选地域的火山方舟管理接口，列出账号配置的推理接入点。",
          en: "Connect to the selected region’s Ark management API to list the account’s configured inference endpoints.",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    ctx.setup.check("ark-endpoints", {
      place: "extension-deployment",
      async run({ config }) {
        // Setup checks do not receive the execution tier. Describe the effect of each
        // tier without probing the management API or reading any credential values.
        if (
          typeof config !== "object" ||
          config === null ||
          !("management" in config) ||
          !config.management
        ) {
          return {
            status: "ok",
            reason: {
              en: "Ark uses /models without optional management keys.",
              zh: "未配置可选管理密钥，方舟使用 /models 列出模型。",
            },
          };
        }
        return {
          status: "unknown",
          reason: {
            en: "In isolated mode, signed endpoint discovery (ListEndpoints) is unavailable. Ark falls back to /models. Data-plane models remain usable. Full access supports signed discovery.",
            zh: "隔离模式下无法使用管理密钥发现推理接入点（ListEndpoints），方舟回退到 /models，数据面模型仍可使用。完整访问模式支持签名查询。",
          },
        };
      },
    });
    const configReference = ctx.secrets?.configReference;
    // Lenient: the platform's config may lack the (overridable) key
    const platform = (): z.infer<typeof CallConfig> | undefined => {
      const cfg = (configReference ? PublicConfig : CallConfig).safeParse(ctx.config ?? {});
      return cfg.success ? cfg.data : undefined;
    };
    const cfg = platform();
    ctx.provide(
      MODEL_PROVIDER_EXTENSION_POINT_V2,
      createArkProvider({
        configReference,
        apiKey: configReference ? undefined : cfg?.apiKey,
        region: cfg?.region,
        management: cfg?.management,
        platformRegion: () => platform()?.region,
        log: ctx.log,
        net: ctx.net,
      }),
    );
  },
});
