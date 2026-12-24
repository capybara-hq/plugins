import {
  configUrlFetch,
  defineExtension,
  type ExtensionContext,
  type ExtensionNet,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCacheInfo,
  ModelError,
  type ModelInfo,
  type ModelProvider,
  type ModelStreamEvent,
  secret,
  ui,
} from "@capybara-hq/plugin-sdk";
import type OpenAI from "openai";
import { z } from "zod";
import { DIALECTS, type Dialect, IMPLICIT_CACHE, PROVIDER } from "./dialects.js";
import { streamChat } from "./map-stream.js";
import { isolatedOpenAI } from "./openai-client.js";

const EndpointModelSchema = z.object({
  /** 端点上的原始模型 id（可含 `/`，如 vLLM 的 `Qwen/Qwen3-8B`）。 */
  id: ui(z.string().min(1), { label: { zh: "模型 ID", en: "Model ID" } }),
  contextWindow: ui(z.number().int().positive(), {
    label: { zh: "上下文窗口", en: "Context window" },
  }),
  maxOutputTokens: ui(z.number().int().positive(), {
    label: { zh: "最大输出", en: "Max output tokens" },
  }),
  /** 是否接受图片（`image_url`）；缺省 false。各方言的出处见 `dialects.ts`。 */
  vision: ui(z.boolean().optional(), { label: { zh: "图片输入", en: "Image input" } }),
  /**
   * 是否接受 PDF（`file` 内容）；缺省 false。只有 `pdfInput` 的方言（generic、qwen）能开启，其余方言配置校验拒绝。
   * 开启后内核也把 `text/*` 附件作为文档块发来，插件解码成文本片段。
   */
  documents: ui(z.boolean().optional(), { label: { zh: "PDF 输入", en: "PDF input" } }),
  reasoning: ui(z.boolean().optional(), { label: { zh: "推理", en: "Reasoning" } }),
  /**
   * Prompt caching of the model: false declares none, true on `generic` declares an implicit
   * (non-guaranteed) cache, unset takes the dialect's declaration.
   */
  caching: ui(z.boolean().optional(), { label: { zh: "提示缓存", en: "Prompt caching" } }),
  streamIdleTimeoutMs: ui(z.number().int().positive().optional(), {
    label: { zh: "流空闲超时", en: "Stream idle timeout" },
  }),
});

// strictObject：密钥不在端点里（见 apiKeys），误写的 `apiKey` 直接报错，而不是被静默丢掉后发出不带凭据的请求
const EndpointSchema = z.strictObject({
  /** 端点名：对外模型 id 为 `<端点名>/<模型 id>`，所以不能含 `/`。 */
  name: ui(
    z
      .string()
      .refine(
        (name) =>
          /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) &&
          name !== "constructor" &&
          name !== "prototype",
        "endpoint name must match [A-Za-z0-9][A-Za-z0-9._-]* and cannot be constructor or prototype",
      ),
    { label: { zh: "端点名", en: "Name" } },
  ),
  baseUrl: ui(z.string().url(), { label: { zh: "接口地址", en: "API URL" } }),
  dialect: ui(z.enum(["generic", "deepseek", "qwen", "ark"]), {
    label: { zh: "方言", en: "Dialect" },
  }),
  /** 中途 system 是否以原位置的 system 消息发送；未给时取方言默认。 */
  midConversationSystem: ui(z.boolean().optional(), {
    label: { zh: "原位置 system 消息", en: "In-place system messages" },
  }),
  models: ui(
    z
      .array(EndpointModelSchema)
      .min(1)
      .refine((ms) => new Set(ms.map((m) => m.id)).size === ms.length, "duplicate model id"),
    { label: { zh: "模型", en: "Models" } },
  ),
});

export type EndpointModelConfig = z.infer<typeof EndpointModelSchema>;
export type EndpointConfig = z.input<typeof EndpointSchema>;

const DeploymentShape = z.object({
  endpoints: ui(
    z
      .array(EndpointSchema)
      .min(1)
      .refine((es) => new Set(es.map((e) => e.name)).size === es.length, "duplicate endpoint name")
      .meta({
        purpose: {
          zh: "配置可供智能体使用的模型、提供这些模型的接口地址，以及发送对话时使用的协议格式。",
          en: "Configure which models agents can use, which API hosts serve them, and how to format conversation requests for each host.",
        },
      }),
    { label: { zh: "端点", en: "Endpoints" } },
  ),
  /**
   * Endpoint name -> API key; an endpoint without a key (an internal vLLM) has no entry and its
   * requests carry no Authorization header. An org copy starts as `{}`: the platform's keys never
   * reach it, so a kept platform endpoint is called without a key unless the org enters one.
   */
  apiKeys: ui(
    secret(
      z.record(z.string(), z.string().min(1)).meta({
        purpose: {
          zh: "仅向与密钥名称匹配的模型接口发送对应的 API 密钥，以验证对话请求。",
          en: "Send each configured API key only to its named model endpoint to authenticate conversation requests.",
        },
      }),
    ),
    {
      label: { zh: "API 密钥（按端点名）", en: "API keys (by endpoint name)" },
    },
  ).default({}),
});

/** PDF input only on dialects that take it; every `apiKeys` key names a configured endpoint. */
function checkConfig(
  cfg: { endpoints?: EndpointConfig[] | undefined; apiKeys?: Record<string, string> },
  ctx: z.RefinementCtx,
): void {
  const endpoints = cfg.endpoints ?? [];
  endpoints.forEach((e, i) => {
    if (DIALECTS[e.dialect].pdfInput) return;
    e.models.forEach((m, j) => {
      if (m.documents !== true) return;
      ctx.addIssue({
        code: "custom",
        path: ["endpoints", i, "models", j, "documents"],
        message: `dialect "${e.dialect}" does not accept PDF documents; documents must be false`,
      });
    });
  });
  const names = new Set(endpoints.map((e) => e.name));
  for (const key of Object.keys(cfg.apiKeys ?? {})) {
    if (!names.has(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKeys", key],
        message: `apiKeys["${key}"] does not match any endpoint name`,
      });
    }
  }
}

/**
 * Deployment config; both fields are org-overridable. The keys live in the top-level `apiKeys`
 * (endpoint name -> key): the kernel only recognizes `secret()` on object field paths, so a key
 * inside an `endpoints[]` element could be neither redacted nor stored encrypted.
 */
const DeploymentConfig = DeploymentShape.superRefine(checkConfig);

/**
 * A config as a call or setup reads it: the platform may leave the (required, overridable)
 * endpoints empty, leaving them to the orgs (the kernel's load gate relaxes the field).
 */
const PartialConfig = DeploymentShape.partial({ endpoints: true });
const CallConfig = PartialConfig.superRefine(checkConfig);
const PublicConfig = PartialConfig.omit({ apiKeys: true }).superRefine(checkConfig);

export interface OpenAICompatibleProviderOptions {
  configReference?: ExtensionContext["secrets"]["configReference"];
  /** The platform's endpoints: used for calls without a per-call config. */
  endpoints?: EndpointConfig[] | undefined;
  /** Endpoint name -> API key, with `endpoints`. */
  apiKeys?: Record<string, string> | undefined;
  /** The brokered HTTP client for all endpoint requests. */
  net?: Pick<ExtensionNet, "fetch"> | undefined;
  /** Live platform defaults used for endpoint routing and calls without per-call configuration. */
  platform?: (() => PlatformDefaults) | undefined;
}

interface PlatformDefaults {
  endpoints?: EndpointConfig[] | undefined;
  apiKeys?: Record<string, string> | undefined;
}

/** The platform's endpoints and keys now: live from `platform` when given, else the fixed options. */
function platformDefaults(opts: OpenAICompatibleProviderOptions): PlatformDefaults {
  return (
    opts.platform?.() ?? {
      endpoints: opts.endpoints,
      apiKeys: opts.configReference ? undefined : opts.apiKeys,
    }
  );
}

interface Endpoint {
  cfg: EndpointConfig;
  dialect: Dialect;
  midConversationSystem: boolean;
}

interface Resolved {
  endpoints: Endpoint[];
  apiKeys: Record<string, string>;
}

/** Refuse requests when the caller did not supply the platform HTTP client. */
const NO_NET: Pick<ExtensionNet, "fetch"> = {
  fetch: async () => {
    throw new ModelError(
      "invalid_request",
      "OpenAI-compatible: model requests need the platform's network client",
    );
  },
};

function toEndpoint(cfg: EndpointConfig): Endpoint {
  const dialect = DIALECTS[cfg.dialect];
  return {
    cfg,
    dialect,
    midConversationSystem: cfg.midConversationSystem ?? dialect.midConversationSystem,
  };
}

/**
 * The endpoints and keys of this call: the org's effective config (`config`) as a whole when
 * given, else the platform defaults. Never mixes the two: a platform key must not reach an org
 * copy (it would be sent to whatever endpoint the org names).
 */
function resolve(opts: OpenAICompatibleProviderOptions, config: unknown): Resolved {
  if (config === undefined) {
    const d = platformDefaults(opts);
    return {
      endpoints: (d.endpoints ?? []).map(toEndpoint),
      apiKeys: opts.configReference ? {} : (d.apiKeys ?? {}),
    };
  }
  const parsed = (opts.configReference ? PublicConfig : CallConfig).safeParse(config);
  if (!parsed.success) {
    throw new ModelError("invalid_request", "OpenAI-compatible: the extension config is invalid");
  }
  return {
    endpoints: (parsed.data.endpoints ?? []).map(toEndpoint),
    apiKeys: opts.configReference ? {} : ((parsed.data as PlatformDefaults).apiKeys ?? {}),
  };
}

function makeClient(
  opts: OpenAICompatibleProviderOptions,
  cfg: EndpointConfig,
  apiKey: string | undefined,
  orgId: string | undefined,
  authenticated: boolean,
): OpenAI {
  const platform = (platformDefaults(opts).endpoints ?? []).map((endpoint) => endpoint.baseUrl);
  const net = opts.net ?? NO_NET;
  const reference = opts.configReference;
  const fetch: ExtensionNet["fetch"] =
    reference && authenticated
      ? async (url, init, options) =>
          net.fetch(url, init, { ...options, secretRef: await reference("chat") })
      : (url, init, options) => net.fetch(url, init, options);
  // No OPENAI_* env var is read (isolatedOpenAI): never send a host value to another service
  return isolatedOpenAI({
    baseURL: cfg.baseUrl,
    // The SDK requires a credential: a keyless endpoint (an internal vLLM) gets a placeholder and
    // the Authorization header is removed below
    apiKey: apiKey ?? "unused",
    fetchOptions: { redirect: "error" },
    fetch: configUrlFetch({ fetch }, { url: cfg.baseUrl, platform, orgId }),
    ...(apiKey === undefined ? { defaultHeaders: { Authorization: null } } : {}),
    // Retries belong to the kernel's degradation ladder
    maxRetries: 0,
  });
}

function cacheOf(dialect: Dialect, caching: boolean | undefined): { cache?: ModelCacheInfo } {
  if (caching === false) return {};
  const cache = dialect.cache ?? (caching === true ? IMPLICIT_CACHE : undefined);
  // A copy per model info: no two share one object.
  return cache === undefined ? {} : { cache: { ...cache, ttlOptions: [...cache.ttlOptions] } };
}

function modelInfo(ep: Endpoint, m: EndpointModelConfig): ModelInfo {
  const reasoning = m.reasoning ?? false;
  return {
    id: `${ep.cfg.name}/${m.id}`,
    displayName: `${ep.cfg.name}/${m.id}`,
    contextWindow: m.contextWindow,
    maxOutputTokens: m.maxOutputTokens,
    capabilities: {
      tools: true,
      vision: m.vision ?? false,
      // Config validation already refuses it on dialects without PDF input; a direct
      // construction is guarded here too
      documents: (m.documents ?? false) && ep.dialect.pdfInput,
      reasoning,
      midConversationSystem: ep.midConversationSystem,
    },
    ...(m.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: m.streamIdleTimeoutMs } : {}),
    parameters: ep.dialect.parameters({ reasoning, maxOutputTokens: m.maxOutputTokens }),
    ...cacheOf(ep.dialect, m.caching),
  };
}

/**
 * model-provider@2 on the official `openai` SDK's `chat.completions`. No process state: the
 * endpoints and keys can differ per organization, so the client is built per call.
 */
export function createOpenAICompatibleProvider(
  opts: OpenAICompatibleProviderOptions,
): ModelProvider {
  return {
    async listModels(call) {
      const { endpoints } = resolve(opts, call?.config);
      return endpoints.flatMap((ep) => ep.cfg.models.map((m) => modelInfo(ep, m)));
    },
    async *stream(req, call): AsyncGenerator<ModelStreamEvent> {
      const { endpoints, apiKeys } = resolve(opts, call.config);
      const slash = req.model.indexOf("/");
      const ep =
        slash < 0 ? undefined : endpoints.find((e) => e.cfg.name === req.model.slice(0, slash));
      const upstreamModel = req.model.slice(slash + 1);
      const m = ep?.cfg.models.find((x) => x.id === upstreamModel);
      if (ep === undefined || m === undefined) {
        throw new ModelError("invalid_request", `Model "${req.model}" is not configured`);
      }
      const client = makeClient(
        opts,
        ep.cfg,
        Object.hasOwn(apiKeys, ep.cfg.name) ? apiKeys[ep.cfg.name] : undefined,
        call.orgId,
        call.credentialPresent?.apiKeys === true,
      );
      yield* streamChat(client, req, {
        signal: call.signal,
        target: {
          upstreamModel,
          dialect: ep.dialect,
          midConversationSystem: ep.midConversationSystem,
          model: { reasoning: m.reasoning ?? false, maxOutputTokens: m.maxOutputTokens },
          ...(call.orgId !== undefined ? { orgId: call.orgId } : {}),
        },
      });
    },
  };
}

/** A platform config read leniently; nothing when it is invalid. */
function platformOf(config: unknown, brokered: boolean): PlatformDefaults {
  const parsed = (brokered ? PublicConfig : CallConfig).safeParse(config ?? {});
  return parsed.success ? parsed.data : {};
}

/** OpenAI-compatible (Chat Completions) provider plugin: vLLM, DeepSeek, Qwen, ...; dialects stay in this plugin. */
export default defineExtension({
  name: PROVIDER,
  version: "0.1.0-rc.23",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        zh: "将智能体的对话和工具结果发送到配置的 OpenAI 兼容模型接口，并流式返回回复。",
        en: "Send agent conversations and tool results to configured OpenAI-compatible model endpoints and stream their replies.",
      },
    },
  ],
  permissions: {
    credentialPlacements: [
      {
        id: "chat",
        scheme: "bearer",
        field: "apiKeys",
        operation: "model-provider.stream",
        destination: { kind: "model-endpoint", field: "endpoints" },
        method: "POST",
        pathPrefix: "/chat/completions",
        placement: { kind: "bearer" },
        purpose: {
          en: "Authenticate chat only at the selected endpoint",
          zh: "仅在所选端点验证对话请求",
        },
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
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const configReference = ctx.secrets?.configReference;
    ctx.provide(
      MODEL_PROVIDER_EXTENSION_POINT_V2,
      createOpenAICompatibleProvider({
        configReference,
        net: ctx.net,
        // Read the platform defaults at call time so changes take effect without a restart.
        platform: () => platformOf(ctx.config, configReference !== undefined),
      }),
    );
  },
});
