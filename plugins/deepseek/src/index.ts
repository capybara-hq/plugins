import {
  configUrlFetch,
  defineExtension,
  type ExtensionContext,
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
import { toModelError } from "./errors.js";
import { listDeepSeekModels } from "./list.js";
import { streamChat } from "./map-stream.js";
import { isolatedOpenAI } from "./openai-client.js";

const DEFAULT_BASE_URL = "https://api.deepseek.com";

/**
 * Deployment config. Both fields are overridable by an org (the default).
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
            zh: "使用配置的 DeepSeek API 密钥验证模型列表查询和对话请求。",
            en: "Authenticate model discovery and chat requests with the configured DeepSeek API key.",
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
          zh: "指定接收 DeepSeek 模型列表查询和对话请求的接口。",
          en: "Choose the API endpoint that receives DeepSeek model discovery and chat requests.",
        },
      }),
    {
      label: { zh: "接口地址", en: "API URL" },
    },
  ),
});

/** A call's config: the key may be absent (left to the orgs), `auth` before any request. */
const CallConfig = DeploymentConfig.partial({ apiKey: true });
const PublicConfig = DeploymentConfig.omit({ apiKey: true });

/** `ctx.net.fetch`: the kernel's guarded client. */
export type NetFetch = ExtensionNet["fetch"];

export interface DeepSeekDefaults {
  configReference?: ExtensionContext["secrets"]["configReference"];
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  /** Warnings (a malformed list entry skipped); `ctx.log` in the extension. */
  log?: Pick<Logger, "warn"> | undefined;
  /** The platform HTTP client for model discovery and chat requests. */
  netFetch: NetFetch;
  /** Live platform endpoint used to choose which network scope applies. */
  platformBaseUrl?: (() => string | undefined) | undefined;
}

interface Resolved {
  apiKey: string | undefined;
  baseUrl: string;
  platform: string;
}

/**
 * The key and endpoint of this call: the org's effective config (`opts.config`) when given,
 * else the defaults the provider was built with. No key anywhere is `auth`, before any request.
 */
function resolve(defaults: DeepSeekDefaults, opts: ModelCallOptions | undefined): Resolved {
  const reference = defaults.configReference;
  let apiKey = reference ? undefined : defaults.apiKey;
  let baseUrl = defaults.baseUrl ?? DEFAULT_BASE_URL;
  // Resolve an organization's configuration as a whole so a platform key stays on its endpoint.
  if (opts?.config !== undefined) {
    const parsed = (reference ? PublicConfig : CallConfig).safeParse(opts.config);
    if (!parsed.success) {
      throw new ModelError("invalid_request", "DeepSeek: the extension config is invalid");
    }
    const cfg: z.infer<typeof CallConfig> = parsed.data;
    baseUrl = cfg.baseUrl;
    if (!reference) apiKey = cfg.apiKey;
  }
  if (reference ? !opts?.credentialPresent?.apiKey : !apiKey) {
    throw new ModelError("auth", "DeepSeek: no API key is configured");
  }
  const platform = (defaults.platformBaseUrl ?? (() => defaults.baseUrl))() ?? DEFAULT_BASE_URL;
  return {
    apiKey,
    baseUrl,
    platform,
  };
}

/**
 * model-provider@2 for DeepSeek on the official `openai` SDK's Chat Completions. No process state:
 * the client is built per call because the key and endpoint can differ per organization.
 */
export function createDeepSeekProvider(defaults: DeepSeekDefaults): ModelProvider {
  const reference = defaults.configReference;
  const net = (id: "catalog" | "chat"): Pick<ExtensionNet, "fetch"> => ({
    fetch: reference
      ? async (url, init, options) =>
          defaults.netFetch(url, init, { ...options, secretRef: await reference(id) })
      : defaults.netFetch,
  });
  return {
    async listModels(opts?: ModelCallOptions & { signal?: AbortSignal }) {
      const signal = opts?.signal;
      if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
      const { apiKey, baseUrl, platform } = resolve(defaults, opts);
      const http = configUrlFetch(net("catalog"), { url: baseUrl, platform, orgId: opts?.orgId });
      return listDeepSeekModels(baseUrl, apiKey, http, defaults.log, signal);
    },
    async *stream(req, opts) {
      let client: OpenAI;
      try {
        const { apiKey, baseUrl, platform } = resolve(defaults, opts);
        // No OPENAI_* env var is read (isolatedOpenAI): never send a host value to another service
        client = isolatedOpenAI({
          baseURL: baseUrl,
          apiKey: apiKey ?? "unused",
          ...(apiKey === undefined && { defaultHeaders: { Authorization: null } }),
          fetch: configUrlFetch(net("chat"), { url: baseUrl, platform, orgId: opts.orgId }),
          // Retries belong to the kernel's degradation ladder
          maxRetries: 0,
        });
      } catch (e) {
        throw toModelError(e, opts.signal);
      }
      yield* streamChat(client, req, opts.signal);
    },
  };
}

/** DeepSeek model provider plugin: native Chat Completions, thinking mode, `/models` listing. */
export default defineExtension({
  name: "deepseek",
  version: "0.1.0-rc.19",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        zh: "为智能体提供 DeepSeek 模型，将对话和工具结果交给模型，并流式返回回复。",
        en: "Provide DeepSeek models to agents by sending conversation content and tool results and streaming the replies.",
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
        pathPrefix: "/models",
        placement: { kind: "bearer" },
        purpose: { en: "List available models", zh: "列出可用模型" },
      },
      {
        id: "chat",
        scheme: "bearer",
        field: "apiKey",
        operation: "model-provider.stream",
        destination: { kind: "config-url", field: "baseUrl" },
        method: "POST",
        pathPrefix: "/chat/completions",
        placement: { kind: "bearer" },
        purpose: { en: "Stream chat replies", zh: "流式接收对话回复" },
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
        value: "api.deepseek.com",
        purpose: {
          zh: "连接 DeepSeek 的默认接口，读取可用模型并发送对话请求。",
          en: "Connect to DeepSeek’s default API to list available models and send chat requests.",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    const configReference = ctx.secrets?.configReference;
    // Lenient: the platform's config may lack the (overridable) key
    const platform = (): z.infer<typeof CallConfig> | undefined => {
      const cfg = (configReference ? PublicConfig : CallConfig).safeParse(ctx.config ?? {});
      return cfg.success ? cfg.data : undefined;
    };
    const cfg = platform();
    ctx.provide(
      MODEL_PROVIDER_EXTENSION_POINT_V2,
      createDeepSeekProvider({
        configReference,
        apiKey: configReference ? undefined : cfg?.apiKey,
        baseUrl: cfg?.baseUrl,
        log: ctx.log,
        netFetch: (url, init, opts) => ctx.net.fetch(url, init, opts),
        platformBaseUrl: () => platform()?.baseUrl,
      }),
    );
  },
});
