import {
  configUrlFetch,
  defineExtension,
  EFFORT_VALUES,
  type Effort,
  type ExtensionContext,
  type ExtensionNet,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCallOptions,
  ModelError,
  type ModelInfo,
  type ModelParameter,
  type ModelProvider,
  type ModelStreamEvent,
  secret,
  ui,
} from "@capybara-hq/plugin-sdk";
import type OpenAI from "openai";
import { z } from "zod";
import { cacheInfo } from "./cache.js";
import { generateOpenAIImage, imageModelInfo, KNOWN_IMAGE_MODEL_IDS } from "./image.js";
import { streamResponses } from "./map-stream.js";
import { isolatedOpenAI } from "./openai-client.js";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/** `ctx.net.fetch`: the kernel's guarded client. */
export type NetFetch = ExtensionNet["fetch"];

const EffortLevel = z.enum(EFFORT_VALUES as [Effort, ...Effort[]], {
  error: `effort level must be one of ${EFFORT_VALUES.join(", ")}`,
});

const ModelConfigSchema = z.object({
  id: ui(z.string().min(1), { label: { zh: "模型 ID", en: "Model ID" } }),
  contextWindow: ui(z.number().int().positive(), {
    label: { zh: "上下文窗口", en: "Context window" },
  }),
  maxOutputTokens: ui(z.number().int().positive(), {
    label: { zh: "最大输出", en: "Max output tokens" },
  }),
  reasoning: ui(z.boolean(), { label: { zh: "推理", en: "Reasoning" } }),
  vision: ui(z.boolean(), { label: { zh: "图片输入", en: "Image input" } }),
  /**
   * 是否接受 PDF（`input_file`）。缺省 false：由部署按模型开启。文档未列出逐模型清单，PDF 的页面图像需要
   * 支持视觉的模型（gpt-4o 及以后；https://developers.openai.com/api/docs/guides/pdf-files ，2026-10-21 核实）。
   */
  documents: ui(z.boolean().optional(), { label: { zh: "PDF 输入", en: "PDF input" } }),
  streamIdleTimeoutMs: ui(z.number().int().positive().optional(), {
    label: { zh: "流空闲超时", en: "Stream idle timeout" },
  }),
  /**
   * 该模型接受的 effort 档位（按给定顺序声明）；档位因模型而异（如 gpt-5-nano 不接受 max），
   * 未给时用 low / medium / high。
   */
  effortLevels: ui(z.array(EffortLevel).min(1).optional(), {
    label: { zh: "思考深度档位", en: "Effort levels" },
  }),
});

export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export interface OpenAIProviderOptions {
  configReference?: ExtensionContext["secrets"]["configReference"];
  /**
   * Defaults for a call made without a per-call config (a conformance run); an org's call carries
   * its whole effective config and never mixes these in.
   */
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  organization?: string | undefined;
  /** listModels is generated from it. */
  models?: ModelConfig[] | undefined;
  /** 部署级默认值："off" 时不请求推理摘要；默认 "auto"。agent 的 thinking 参数可覆盖。 */
  reasoningSummary?: "auto" | "off" | undefined;
  /**
   * Image generation model ids; ids without facts in the plugin's table are ignored with one
   * warning. None by default.
   */
  imageModels?: string[] | undefined;
  /** Receives the warning about ignored image model ids. */
  log?: { warn(message: string): void } | undefined;
  /** The platform HTTP client for all OpenAI requests. */
  netFetch: NetFetch;
  /** Live platform endpoint used to choose which network scope applies. */
  platformBaseUrl?: (() => string | undefined) | undefined;
}

/**
 * 推理模型声明的参数（非推理模型为空）：
 * - `effort`：档位取模型配置的 `effortLevels`（未给时 low / medium / high），原样映射为 `reasoning.effort`；
 *   不给默认值（API 默认值因模型而异），未设置时不发送；
 * - `thinking`：`on|summarized`，映射为是否带 `reasoning.summary`；不给默认值，未设置时请求摘要
 *   （部署默认）。部署配置 `reasoningSummary` 为 "off" 时不声明：未完成组织验证的账号请求摘要会被拒绝（不可重试），
 *   不能让 agent 选到。
 */
function reasoningParameters(m: ModelConfig, reasoningSummary: "auto" | "off"): ModelParameter[] {
  const effort: ModelParameter = {
    key: "effort",
    standard: "effort",
    // 未配置时用 low / medium / high：所有 OpenAI 推理模型都接受
    schema: { type: "string", enum: [...(m.effortLevels ?? ["low", "medium", "high"])] },
    label: { zh: "思考深度", en: "Effort" },
    description: {
      zh: "越高思考越充分，耗时与用量越多；未设置时用模型默认值",
      en: "Higher means more thorough reasoning, more time and tokens; unset uses the model default",
    },
  };
  if (reasoningSummary === "off") return [effort];
  return [
    effort,
    {
      key: "thinking",
      standard: "thinking",
      schema: { type: "string", enum: ["on", "summarized"] },
      label: { zh: "思考模式", en: "Thinking" },
      description: {
        zh: "summarized 返回推理摘要供界面展示，on 不返回；未设置时返回",
        en: "summarized streams a reasoning summary, on does not; unset streams it",
      },
    },
  ];
}

function modelInfo(m: ModelConfig, reasoningSummary: "auto" | "off"): ModelInfo {
  return {
    id: m.id,
    displayName: m.id,
    contextWindow: m.contextWindow,
    maxOutputTokens: m.maxOutputTokens,
    capabilities: {
      tools: true,
      vision: m.vision,
      reasoning: m.reasoning,
      // Prefix caching is automatic; `cache` below declares its lifetime
      // 中途 system 以 developer 输入项实现
      midConversationSystem: true,
      documents: m.documents ?? false,
    },
    ...(m.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: m.streamIdleTimeoutMs } : {}),
    cache: cacheInfo(m.id),
    parameters: m.reasoning ? reasoningParameters(m, reasoningSummary) : [],
  };
}

interface Resolved {
  client: OpenAI;
  models: ModelConfig[];
  reasoningSummary: "auto" | "off";
  imageModels: string[];
}

type OpenAIPlacement = "responses" | "edit" | "generate";

function parseCallConfig(
  opts: OpenAIProviderOptions,
  call: ModelCallOptions | undefined,
): CallConfigValue {
  const reference = opts.configReference;
  if (call?.config === undefined) {
    // The setup defaults serve only a call without a per-call config
    return {
      apiKey: reference ? undefined : opts.apiKey,
      baseUrl: opts.baseUrl ?? DEFAULT_BASE_URL,
      organization: opts.organization,
      models: opts.models,
      reasoningSummary: opts.reasoningSummary ?? "auto",
      imageModels: opts.imageModels,
    };
  }
  const parsed = (reference ? PublicConfig : CallConfig).safeParse(call.config);
  if (!parsed.success) {
    throw new ModelError("invalid_request", "OpenAI: the extension config is invalid");
  }
  return parsed.data;
}

function buildOpenAITransport(
  opts: OpenAIProviderOptions,
  cfg: CallConfigValue,
  call: ModelCallOptions | undefined,
  placement: OpenAIPlacement | undefined,
): typeof fetch {
  const reference = opts.configReference;
  const platform = (opts.platformBaseUrl ?? (() => opts.baseUrl))();
  const fetchFn: NetFetch =
    reference && placement
      ? async (url, init, options) =>
          opts.netFetch(url, init, { ...options, secretRef: await reference(placement) })
      : opts.netFetch;
  const transport = configUrlFetch(
    { fetch: fetchFn },
    {
      url: cfg.baseUrl ?? DEFAULT_BASE_URL,
      platform: platform === undefined ? DEFAULT_BASE_URL : [platform, DEFAULT_BASE_URL],
      orgId: call?.orgId,
    },
  );
  // Give the SDK a local Response constructor for its FormData probe so it never
  // claims an image-edit credential for the SDK's synthetic data URL.
  return Object.assign(transport, { Response });
}

function resolveImageModels(
  configured: string[] | undefined,
  log: OpenAIProviderOptions["log"],
): string[] {
  const configuredImageModels = configured ?? [];
  // An id without facts (a retired or misspelled model) is skipped, never a broken provider
  const unknown = configuredImageModels.filter((id) => !KNOWN_IMAGE_MODEL_IDS.includes(id));
  if (unknown.length > 0) {
    log?.warn(
      `openai: ignoring unknown image model(s) ${unknown.join(", ")}; known: ${KNOWN_IMAGE_MODEL_IDS.join(", ")}`,
    );
  }
  return configuredImageModels.filter((id) => KNOWN_IMAGE_MODEL_IDS.includes(id));
}

/** The key, endpoint, models and client of this call: the org's whole effective config. */
function resolveOpenAICall(
  opts: OpenAIProviderOptions,
  call: ModelCallOptions | undefined,
  placement?: OpenAIPlacement,
): Resolved {
  const reference = opts.configReference;
  const cfg = parseCallConfig(opts, call);
  const apiKey = reference ? undefined : cfg.apiKey;
  const missingKey = reference ? Boolean(placement && !call?.credentialPresent?.apiKey) : !apiKey;
  if (missingKey) {
    throw new ModelError("auth", "OpenAI: no API key is configured");
  }
  const baseURL = cfg.baseUrl ?? DEFAULT_BASE_URL;
  const transport = buildOpenAITransport(opts, cfg, call, placement);
  // No OPENAI_* env var is read (isolatedOpenAI): an organization header only when configured
  const client = isolatedOpenAI({
    apiKey: apiKey ?? "unused",
    ...(reference && { defaultHeaders: { Authorization: null } }),
    baseURL,
    organization: cfg.organization ?? null,
    fetch: transport,
    // The kernel handles retries through the fallback ladder.
    maxRetries: 0,
  });
  return {
    client,
    models: cfg.models ?? [],
    reasoningSummary: cfg.reasoningSummary ?? "auto",
    imageModels: resolveImageModels(cfg.imageModels, opts.log),
  };
}

/**
 * model-provider@2 implementation backed by the official SDK and native Responses API.
 * Stateless across calls: key, endpoint, and model table vary per org.
 */
export function createOpenAIProvider(opts: OpenAIProviderOptions): ModelProvider {
  return {
    listModels: async (call) => {
      const { models, reasoningSummary, imageModels } = resolveOpenAICall(opts, call);
      return [
        ...models.map((m) => modelInfo(m, reasoningSummary)),
        ...imageModels.map((id) => imageModelInfo(id)),
      ];
    },
    async generateImage(req, call) {
      const { client, imageModels } = resolveOpenAICall(
        opts,
        call,
        req.referenceImages?.length ? "edit" : "generate",
      );
      if (!imageModels.includes(req.model)) {
        throw new ModelError("invalid_request", `Image model "${req.model}" is not configured`);
      }
      return generateOpenAIImage(client, req, call.signal);
    },
    async *stream(req, call): AsyncGenerator<ModelStreamEvent> {
      const { client, models, reasoningSummary } = resolveOpenAICall(opts, call, "responses");
      const m = models.find((x) => x.id === req.model);
      if (m === undefined) {
        throw new ModelError("invalid_request", `Model "${req.model}" is not configured`);
      }
      yield* streamResponses(client, req, {
        signal: call.signal,
        traits: { reasoning: m.reasoning, reasoningSummary },
        ...(call.orgId !== undefined ? { orgId: call.orgId } : {}),
      });
    },
  };
}

/** 部署级配置。Every field is org-overridable. */
const DeploymentConfig = z.object({
  apiKey: ui(
    secret(
      z
        .string()
        .min(1)
        .meta({
          purpose: {
            zh: "用配置的 OpenAI API 密钥验证对话和图像生成请求。",
            en: "Authenticate conversation and image generation requests with the configured OpenAI API key.",
          },
        }),
    ),
    { label: { zh: "API 密钥", en: "API key" } },
  ),
  baseUrl: ui(
    z
      .string()
      .url()
      .default(DEFAULT_BASE_URL)
      .meta({
        purpose: {
          zh: "指定接收对话和图像生成请求的 OpenAI 兼容接口。",
          en: "Choose the OpenAI-compatible API URL that receives conversation and image generation requests.",
        },
      }),
    { label: { zh: "接口地址", en: "API URL" } },
  ),
  organization: ui(
    z
      .string()
      .min(1)
      .optional()
      .meta({
        purpose: {
          zh: "将请求归到配置的 OpenAI 组织。",
          en: "Attribute API requests to the configured OpenAI organization.",
        },
      }),
    { label: { zh: "组织 ID", en: "Organization" } },
  ),
  models: ui(
    z
      .array(ModelConfigSchema)
      .min(1)
      .meta({
        purpose: {
          zh: "指定智能体可用的对话模型及其上下文、输出和多模态能力。",
          en: "Choose the conversation models agents can use and describe their context, output, and media capabilities.",
        },
      }),
    { label: { zh: "模型", en: "Models" } },
  ),
  /**
   * 推理摘要的部署级默认值："off" 时不发 reasoning.summary（未完成组织验证的账号请求摘要会被拒绝）。
   * agent 设置了 thinking 参数时以参数为准。
   */
  reasoningSummary: ui(
    z
      .enum(["auto", "off"])
      .default("auto")
      .meta({
        purpose: {
          zh: "控制平台默认是否请求推理摘要。",
          en: "Choose whether the platform requests reasoning summaries by default.",
        },
      }),
    {
      label: { zh: "推理摘要", en: "Reasoning summary" },
    },
  ),
  /**
   * Image generation model ids to offer. Any string is accepted (a retired id never breaks the
   * config); ids without facts in the plugin's table are ignored with a warning.
   */
  imageModels: ui(
    z
      .array(z.string().min(1))
      .optional()
      .meta({
        purpose: {
          zh: "选择智能体可用的 OpenAI 图像生成模型。",
          en: "Choose which OpenAI image generation models agents can use.",
        },
      }),
    {
      label: { zh: "图像生成模型", en: "Image generation models" },
    },
  ),
});

/** A call's config: the platform may leave the key and models to the orgs. */
// The isolated client receives only public config. Never parse a credential field there.
const PublicConfig = DeploymentConfig.omit({ apiKey: true }).partial({ models: true });
const CallConfig = DeploymentConfig.partial({ apiKey: true, models: true });
type CallConfigValue = Partial<z.infer<typeof CallConfig>>;

/** OpenAI 供应商插件：官方 SDK + 原生 Responses API。 */
export default defineExtension({
  name: "openai",
  version: "0.1.0-rc.21",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        zh: "为智能体提供 OpenAI 模型，处理对话和工具结果、流式返回回复并生成图片。",
        en: "Provide OpenAI models to agents for streaming replies from conversation and tool results and generating images.",
      },
    },
  ],
  permissions: {
    credentialPlacements: [
      {
        id: "responses",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.stream",
        destination: { kind: "config-url", field: "baseUrl" },
        method: "POST",
        pathPrefix: "/responses",
        placement: { kind: "bearer" },
        purpose: { en: "Stream responses", zh: "流式接收回复" },
      },
      {
        id: "generate",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.generateImage",
        destination: { kind: "config-url", field: "baseUrl" },
        method: "POST",
        pathPrefix: "/images/generations",
        placement: { kind: "bearer" },
        purpose: { en: "Generate images", zh: "生成图片" },
      },
      {
        id: "edit",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.generateImage",
        destination: { kind: "config-url", field: "baseUrl" },
        method: "POST",
        pathPrefix: "/images/edits",
        placement: { kind: "bearer" },
        purpose: { en: "Edit images", zh: "编辑图片" },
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
      ],
    },
    network: [
      {
        value: "api.openai.com",
        purpose: {
          zh: "连接 OpenAI 的默认接口，请求对话回复和图像生成。",
          en: "Connect to OpenAI’s default API to stream model replies and generate images.",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const configReference = ctx.secrets?.configReference;
    // Lenient: the platform may leave the overridable key and models empty
    const platform = (): CallConfigValue | undefined => {
      const cfg = (configReference ? PublicConfig : CallConfig).safeParse(ctx.config ?? {});
      return cfg.success ? cfg.data : undefined;
    };
    const d = platform();
    ctx.provide(
      MODEL_PROVIDER_EXTENSION_POINT_V2,
      createOpenAIProvider({
        configReference,
        apiKey: configReference ? undefined : d?.apiKey,
        baseUrl: d?.baseUrl,
        organization: d?.organization,
        models: d?.models,
        reasoningSummary: d?.reasoningSummary,
        imageModels: d?.imageModels,
        log: ctx.log,
        netFetch: (url, init, o) => ctx.net.fetch(url, init, o),
        platformBaseUrl: () => platform()?.baseUrl,
      }),
    );
  },
});
