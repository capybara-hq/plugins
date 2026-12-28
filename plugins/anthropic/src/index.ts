import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import {
  configUrlFetch,
  defineExtension,
  EFFORT_VALUES,
  type Effort,
  type ExtensionContext,
  type ExtensionNet,
  type Logger,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCallOptions,
  ModelError,
  type ModelInfo,
  type ModelParameter,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  platformOnly,
  secret,
  ui,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { cacheInfoOf } from "./cache.js";
import { toModelError } from "./errors.js";
import type { ServerFallbacks } from "./map-request.js";
import { streamMessages } from "./map-stream.js";

/** 插件用到的 ctx.kv 子集。 */
export interface Kv {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts: { ttlSeconds: number }): Promise<void>;
}

const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
/** A fresh list each time: no shared mutable module state. */
const defaultModels = () => ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];

/**
 * The provider's defaults (the platform's config) and services. The key, endpoint and models of a
 * call with a per-call config (`opts.config`, an org's effective config) come from that config as
 * a whole; these defaults serve only calls without one.
 */
export interface AnthropicProviderOptions {
  configReference?: ExtensionContext["secrets"]["configReference"];
  kv: Kv;
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  /** 允许的模型 id。 */
  models?: string[] | undefined;
  /** Platform-only: a value, or a getter reading `ctx.config` at call time. */
  serverFallbacks: ServerFallbacks | (() => ServerFallbacks);
  /** The platform HTTP client for all Anthropic requests. */
  net: Pick<ExtensionNet, "fetch">;
  /** Live platform endpoint used to choose which network scope applies. */
  platformBaseUrl?: (() => string | undefined) | undefined;
  /** listModels 跳过取不到的模型时记 warn。 */
  log?: Pick<Logger, "warn"> | undefined;
}

const MODEL_CACHE_TTL_SECONDS = 3600;
const trimSlashes = (url: string) => url.replace(/\/+$/, "");

/**
 * The kv key of a cached model. The cache holds the mapped ModelInfo; the version in the key goes up
 * whenever its shape changes, so an upgrade never reads a shape an older version wrote (old keys
 * expire by TTL). v3: `capabilities.documents`. v4: keyed by the endpoint too (sha256 of the base
 * URL, trailing slashes ignored): `ctx.kv` is extension-wide, so an org's own endpoint must not
 * write entries other orgs read. Keyed by endpoint, not by API key: entries hold capability
 * metadata only, never anything a key grants. v5: `cache`.
 */
const modelCacheKey = (baseUrl: string, id: string) =>
  `models:v5:${createHash("sha256").update(trimSlashes(baseUrl)).digest("hex")}:${id}`;
/** 思考阶段可能长时间不发事件。 */
const STREAM_IDLE_TIMEOUT_MS = 300_000;
const FALLBACK_CONTEXT_WINDOW = 200_000;
const FALLBACK_MAX_OUTPUT = 32_000;

/**
 * effort 档位：取 Models API 中逐档的 `supported`；只要出现任一档的字段（含显式 null）就按逐档信息处理，
 * 各档字段都缺失时才用五档。不支持 effort（或一档都不支持）时返回 null。
 */
function effortLevels(e: Anthropic.EffortCapability | undefined): Effort[] | null {
  if (e?.supported !== true) return null;
  if (!EFFORT_VALUES.some((v) => v in e)) return [...EFFORT_VALUES];
  const levels = EFFORT_VALUES.filter((v) => e[v]?.supported === true);
  return levels.length > 0 ? levels : null;
}

/**
 * 模型声明的参数（不声明 temperature：当前模型不接受非默认值）：
 * - `effort`：仅在 Models API 的 `effort.supported` 为真时声明；默认 high（即 API 自身的默认值），
 *   high 不在档位里时不给默认值；
 * - `thinking`：仅在支持 adaptive 思考时声明，取值 `on|summarized`（当前模型不能关闭思考，不提供 off）。
 *   默认 summarized：adaptive 思考必须显式请求，插件一直发 `display: "summarized"`，默认值保持原行为
 *   （A5「默认值只取 API 默认」的有意例外）；`on` 映射为 API 默认的 `display: "omitted"`。
 */
function parametersOf(levels: Effort[] | null, adaptive: boolean): ModelParameter[] {
  const out: ModelParameter[] = [];
  if (levels !== null) {
    out.push({
      key: "effort",
      standard: "effort",
      schema: { type: "string", enum: levels },
      ...(levels.includes("high") ? { default: "high" } : {}),
      label: { zh: "思考深度", en: "Effort" },
      description: {
        zh: "越高思考越充分，耗时与用量越多",
        en: "Higher means more thorough reasoning, more time and tokens",
      },
    });
  }
  if (adaptive) {
    out.push({
      key: "thinking",
      standard: "thinking",
      schema: { type: "string", enum: ["on", "summarized"] },
      default: "summarized",
      label: { zh: "思考模式", en: "Thinking" },
      description: {
        zh: "summarized 返回思考摘要供界面展示；on 只思考、不返回思考文本",
        en: "summarized streams a reasoning summary; on thinks without returning thinking text",
      },
    });
  }
  return out;
}

/**
 * Models API → ModelInfo。`vision` / `documents` 取 `capabilities.image_input` / `pdf_input`（SDK 0.135
 * `ModelCapabilities`：是否接受 image / PDF 内容块；https://platform.claude.com/docs/en/build-with-claude/pdf-support
 * 写明所有在售模型都支持 PDF，2026-10-21 核实）。reasoning 取「支持 adaptive 思考」（插件只发 adaptive）；
 * 没有 capabilities 时按不支持处理（不声明 effort / thinking，请求里不发 thinking 与 effort）。
 */
function mapModelInfo(m: Anthropic.ModelInfo): ModelInfo {
  const caps = m.capabilities;
  const adaptive =
    caps?.thinking?.supported === true && caps.thinking.types?.adaptive?.supported === true;
  return {
    id: m.id,
    displayName: m.display_name,
    contextWindow: m.max_input_tokens ?? FALLBACK_CONTEXT_WINDOW,
    maxOutputTokens: m.max_tokens ?? FALLBACK_MAX_OUTPUT,
    capabilities: {
      tools: true,
      vision: caps?.image_input?.supported === true,
      // PDF 文档块（纯文本文档块所有模型都收，但内核按 documents 一并把关）
      documents: caps?.pdf_input?.supported === true,
      reasoning: adaptive,
      // 中途 system 一律转成 "[system]" user 文本，不用原生 role: "system"（R38）
      midConversationSystem: false,
    },
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    cache: cacheInfoOf(m.id),
    parameters: parametersOf(effortLevels(caps?.effort), adaptive),
  };
}

/** Deployment config. Key, endpoint and models are org-overridable; `serverFallbacks` is not. */
const DeploymentConfig = z.object({
  apiKey: ui(
    secret(
      z
        .string()
        .min(1)
        .meta({
          purpose: {
            zh: "使用配置的 Anthropic API 密钥验证模型查询和对话请求。",
            en: "Authenticate model lookups and conversation requests with the configured Anthropic API key.",
          },
        }),
    ),
    { label: { zh: "API 密钥", en: "API key" } },
  ),
  baseUrl: ui(
    z
      .url()
      .default(ANTHROPIC_DEFAULT_BASE_URL)
      .meta({
        purpose: {
          zh: "指定 Claude 模型查询和对话请求发送到的接口地址。",
          en: "Choose the API URL that receives Claude model lookups and conversation requests.",
        },
      }),
    {
      label: { zh: "接口地址", en: "API URL" },
    },
  ),
  models: ui(
    z
      .array(z.string().min(1))
      .optional()
      .meta({
        purpose: {
          zh: "指定平台向智能体提供的 Claude 模型。",
          en: "Choose which Claude models the platform makes available to agents.",
        },
      }),
    {
      label: { zh: "可用模型", en: "Models" },
    },
  ),
  // Platform operational switch: whether requests opt into the server-side fallback beta
  serverFallbacks: platformOnly(
    ui(
      z
        .enum(["default", "off"])
        .default("default")
        .meta({
          purpose: {
            zh: "让超级管理员控制是否向 Anthropic 请求服务端回退。",
            en: "Let a super admin control whether requests opt in to Anthropic’s server-side fallbacks.",
          },
        }),
      {
        label: { zh: "服务端回退", en: "Server fallbacks" },
      },
    ),
  ),
});

/**
 * A call's config: the key may be absent (the platform may leave it to the orgs); no key is `auth`
 * before any request.
 */
// The isolated client receives only public config. Never parse a credential field there.
const PublicConfig = DeploymentConfig.omit({ apiKey: true });
const CallConfig = DeploymentConfig.partial({ apiKey: true });

/**
 * `ANTHROPIC_CUSTOM_HEADERS` (host env) names, each mapped to `null`. The SDK merges that variable
 * into every request's headers, an org's own endpoint included; a `null` default header removes
 * it. Parsed exactly as the SDK does (lines, name before the first `:`). Capybara never sets it.
 */
function blockedEnvHeaders(): Record<string, null> {
  const out: Record<string, null> = {};
  const env = process.env.ANTHROPIC_CUSTOM_HEADERS;
  if (!env) return out;
  for (const line of env.split("\n")) {
    const colon = line.indexOf(":");
    if (colon >= 0) out[line.substring(0, colon).trim()] = null;
  }
  return out;
}

interface Resolved {
  client: Anthropic;
  baseUrl: string;
  models: string[] | undefined;
}

function placementFor(
  operation: "catalog" | "stream",
  method: string | undefined,
): "catalog" | "messages" | "stream-model" {
  if (operation === "catalog") return "catalog";
  if (method === "POST") return "messages";
  return "stream-model";
}

/**
 * The client of this call: the org's effective config (`opts.config`) as a whole when given, else
 * the defaults. Never mixes a platform key into an org config (an org copy comes without the
 * platform's secrets; mixing would send the platform key to the org's endpoint).
 */
function resolve(
  defaults: AnthropicProviderOptions,
  opts: ModelCallOptions | undefined,
  operation: "catalog" | "stream",
): Resolved {
  const reference = defaults.configReference;
  let apiKey: string | undefined;
  let baseUrl: string;
  let models: string[] | undefined;
  if (opts?.config === undefined) {
    apiKey = reference ? undefined : defaults.apiKey;
    baseUrl = defaults.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL;
    models = defaults.models;
  } else {
    const parsed = (reference ? PublicConfig : CallConfig).safeParse(opts.config);
    if (!parsed.success) {
      throw new ModelError("invalid_request", "Anthropic: the extension config is invalid");
    }
    ({ baseUrl, models } = parsed.data);
    const config: z.infer<typeof CallConfig> = parsed.data;
    if (!reference) apiKey = config.apiKey;
  }
  if (reference ? !opts?.credentialPresent?.apiKey : !apiKey) {
    throw new ModelError("auth", "Anthropic: no API key is configured");
  }
  const platform =
    (defaults.platformBaseUrl ?? (() => defaults.baseUrl))() ?? ANTHROPIC_DEFAULT_BASE_URL;
  const client = new Anthropic({
    apiKey: apiKey ?? "unused",
    // Never read ANTHROPIC_AUTH_TOKEN: no bearer token of the host goes to another endpoint
    authToken: null,
    // Never send host-configured custom headers to any endpoint
    defaultHeaders: { ...blockedEnvHeaders(), ...(reference && { "x-api-key": null }) },
    baseURL: baseUrl,
    fetch: configUrlFetch(
      reference
        ? {
            async fetch(url, init, options) {
              const placement = placementFor(operation, init?.method);
              return defaults.net.fetch(url, init, {
                ...options,
                secretRef: await reference(placement),
              });
            },
          }
        : defaults.net,
      { url: baseUrl, platform, orgId: opts?.orgId },
    ),
    // The kernel handles retries through the fallback ladder.
    maxRetries: 0,
  });
  return { client, baseUrl, models };
}

async function getAnthropicModel(
  opts: AnthropicProviderOptions,
  r: Resolved,
  id: string,
  signal?: AbortSignal,
): Promise<ModelInfo> {
  if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
  const key = modelCacheKey(r.baseUrl, id);
  const cached = await opts.kv.get(key);
  if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
  if (cached !== null) return JSON.parse(cached) as ModelInfo;
  let info: ModelInfo;
  try {
    info = mapModelInfo(await r.client.models.retrieve(id, undefined, signal ? { signal } : {}));
  } catch (e) {
    throw toModelError(e, signal);
  }
  if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
  await opts.kv.set(key, JSON.stringify(info), { ttlSeconds: MODEL_CACHE_TTL_SECONDS });
  return info;
}

// Without configured IDs the kernel permits only the collection route. Keep the curated
// order and prime the same per-model cache used by stream, without following cursor URLs.
async function listDefaultModels(
  opts: AnthropicProviderOptions,
  r: Resolved,
  signal?: AbortSignal,
): Promise<ModelInfo[]> {
  if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
  let data: Anthropic.ModelInfo[];
  try {
    ({ data } = await r.client.models.list({}, signal ? { signal } : {}));
  } catch (e) {
    throw toModelError(e, signal);
  }
  if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
  const models: ModelInfo[] = [];
  for (const id of defaultModels()) {
    const model = data.find((item) => item.id === id);
    if (!model) continue;
    const info = mapModelInfo(model);
    await opts.kv.set(modelCacheKey(r.baseUrl, id), JSON.stringify(info), {
      ttlSeconds: MODEL_CACHE_TTL_SECONDS,
    });
    models.push(info);
  }
  return models;
}

// For configured IDs, skip permanent failures but never cache a partial catalog on a retryable error.
async function listConfiguredModels(
  opts: AnthropicProviderOptions,
  resolved: Resolved,
  ids: string[],
  signal?: AbortSignal,
): Promise<ModelInfo[]> {
  const settled = await Promise.allSettled(
    ids.map((id) => getAnthropicModel(opts, resolved, id, signal)),
  );
  if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
  const out: ModelInfo[] = [];
  let retryable: ModelError | undefined;
  let firstError: ModelError | undefined;
  for (let i = 0; i < settled.length; i++) {
    const r = settled[i];
    if (!r) continue;
    if (r.status === "fulfilled") {
      out.push(r.value);
      continue;
    }
    const e = toModelError(r.reason);
    firstError ??= e;
    if (e.retryable) {
      retryable ??= e;
      continue;
    }
    opts.log?.warn("cannot load anthropic model; skipping", { model: ids[i], err: e });
  }
  if (retryable !== undefined) throw retryable;
  if (out.length === 0 && firstError !== undefined) throw firstError;
  return out;
}

/**
 * Look up model metadata (kv-cached), only send thinking for models with adaptive thinking,
 * and keep only declared parameter keys (belt-and-suspenders to avoid 400 on unsupported effort).
 */
async function* streamAnthropic(
  opts: AnthropicProviderOptions,
  serverFallbacks: () => ServerFallbacks,
  req: ModelRequest,
  signal: AbortSignal,
  call: ModelCallOptions,
): AsyncGenerator<ModelStreamEvent> {
  const r = resolve(opts, call, "stream");
  const info = await getAnthropicModel(opts, r, req.model, signal);
  const declared = new Set(info.parameters.map((d) => d.key));
  const params = Object.fromEntries(Object.entries(req.params).filter(([k]) => declared.has(k)));
  yield* streamMessages(
    r.client,
    { ...req, params },
    { signal, serverFallbacks: serverFallbacks(), thinking: info.capabilities.reasoning },
  );
}

/**
 * model-provider@2 on the official SDK and the native Messages API. No process state: model info is
 * cached in kv, and the client is built per call because the key and endpoint can differ per org.
 */
export function createAnthropicProvider(opts: AnthropicProviderOptions): ModelProvider {
  const serverFallbacks = (): ServerFallbacks =>
    typeof opts.serverFallbacks === "function" ? opts.serverFallbacks() : opts.serverFallbacks;

  return {
    async listModels(call?: ModelCallOptions & { signal?: AbortSignal }): Promise<ModelInfo[]> {
      const resolved = resolve(opts, call, "catalog");
      if (resolved.models === undefined) return listDefaultModels(opts, resolved, call?.signal);
      return listConfiguredModels(opts, resolved, resolved.models, call?.signal);
    },
    stream: (req, { signal, ...call }) => streamAnthropic(opts, serverFallbacks, req, signal, call),
  };
}

/** Anthropic 供应商插件：官方 SDK + 原生 Messages API（不经 OpenAI 兼容层）。 */
export default defineExtension({
  name: "anthropic",
  version: "0.1.0-rc.20",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        zh: "为智能体提供 Claude 模型，将对话内容和工具结果交给模型，并流式返回回复。",
        en: "Provide Claude models to agents by sending conversation content and tool results and streaming the replies.",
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
        destination: { kind: "config-url", field: "baseUrl" },
        method: "GET",
        pathPrefix: "/v1/models",
        placement: { kind: "named-header", name: "x-api-key" },
        purpose: { en: "List model capabilities", zh: "列出模型能力" },
      },
      {
        id: "stream-model",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.stream",
        destination: { kind: "config-url", field: "baseUrl" },
        method: "GET",
        pathPrefix: "/v1/models",
        placement: { kind: "named-header", name: "x-api-key" },
        purpose: { en: "Check model capabilities before streaming", zh: "流式回复前查询模型能力" },
      },
      {
        id: "messages",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.stream",
        destination: { kind: "config-url", field: "baseUrl" },
        method: "POST",
        pathPrefix: "/v1/messages",
        placement: { kind: "named-header", name: "x-api-key" },
        purpose: { en: "Stream messages", zh: "流式接收消息" },
      },
    ],
    kv: {
      purpose: {
        en: "Cache Anthropic model metadata by API endpoint and model ID for one hour to reduce repeated model lookups.",
        zh: "按 API 端点和模型 ID 缓存 Anthropic 模型元数据一小时，减少重复查询。",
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
        value: "api.anthropic.com",
        purpose: {
          zh: "连接 Anthropic 的默认接口，获取 Claude 模型能力并流式接收回复。",
          en: "Connect to Anthropic’s default API to look up Claude model capabilities and stream replies.",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const configReference = ctx.secrets?.configReference;
    // Lenient: the platform's config may lack the (overridable) key. ctx.config is read when used,
    // so a hot platform change applies at once.
    const platform = (): z.infer<typeof CallConfig> | undefined => {
      const now = (configReference ? PublicConfig : CallConfig).safeParse(ctx.config ?? {});
      return now.success ? now.data : undefined;
    };
    const cfg = platform();
    ctx.provide(
      MODEL_PROVIDER_EXTENSION_POINT_V2,
      createAnthropicProvider({
        configReference,
        get kv() {
          return ctx.kv;
        },
        apiKey: configReference ? undefined : cfg?.apiKey,
        baseUrl: cfg?.baseUrl,
        models: cfg?.models,
        serverFallbacks: () => platform()?.serverFallbacks ?? "default",
        net: ctx.net,
        platformBaseUrl: () => platform()?.baseUrl,
        log: ctx.log,
      }),
    );
  },
});
