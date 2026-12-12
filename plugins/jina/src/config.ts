import {
  type ExtensionContext,
  type ExtensionNet,
  platformOnly,
  secret,
  ui,
  WebProviderError,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Deployment config. The API key is org-overridable: the platform may hold a shared API key, or
 * leave it empty so each org saves its own. The search and reader URLs are platform-only, so the
 * kernel can place a platform key on them for an isolated revision (it never sends a platform secret
 * to a URL an org chose).
 */
export const JinaDeployment = z.object({
  apiKey: ui(
    secret(
      z
        .string()
        .trim()
        // a refinement, not .regex(): a regex becomes a JSON Schema `pattern`, which the isolated
        // tier's config subset does not take; this rule is checked where the schema parses
        .refine((v) => /^[\x21-\x7e]+$/.test(v), "must be printable ASCII without spaces")
        .optional()
        .meta({
          purpose: {
            zh: "用配置的 Jina API 密钥验证网络搜索和网页读取请求。",
            en: "Authenticate web search and page-reading requests with the configured Jina API key.",
          },
        }),
    ),
    {
      label: { zh: "API 密钥", en: "API key" },
      help: {
        zh: "在 jina.ai 的 API 控制台创建。",
        en: "Create one in the Jina API dashboard at jina.ai.",
      },
    },
  ),
  searchUrl: platformOnly(
    ui(
      z
        .string()
        .url()
        .default("https://s.jina.ai")
        .meta({
          purpose: {
            zh: "指定接收智能体网络搜索词的接口。",
            en: "Choose the API endpoint that receives agents’ web search queries.",
          },
        }),
      {
        label: { zh: "搜索接口地址", en: "Search API URL" },
        advanced: true,
      },
    ),
  ),
  readerUrl: platformOnly(
    ui(
      z
        .string()
        .url()
        .default("https://r.jina.ai")
        .meta({
          purpose: {
            zh: "指定接收网页地址并返回网页正文的接口。",
            en: "Choose the API endpoint that receives page URLs and returns their content.",
          },
        }),
      {
        label: { zh: "读取接口地址", en: "Reader API URL" },
        advanced: true,
      },
    ),
  ),
});

export type JinaConfig = { apiKey?: string | undefined; searchUrl: string; readerUrl: string };

/** Every field optional: a platform that leaves the key empty must still parse. */
const CallConfig = JinaDeployment.partial();

/** The call's effective config (a missing endpoint takes its default), or undefined when invalid. */
export function parseJinaConfig(config: unknown): JinaConfig | undefined {
  const parsed = CallConfig.safeParse(config ?? {});
  if (!parsed.success) return undefined;
  const { apiKey, searchUrl, readerUrl } = parsed.data;
  return {
    apiKey: apiKey === "" ? undefined : apiKey,
    searchUrl: searchUrl ?? "https://s.jina.ai",
    readerUrl: readerUrl ?? "https://r.jina.ai",
  };
}

/**
 * True when the effective config holds an API key: its value in process, or its presence flag when
 * the kernel keeps the key (an isolated revision).
 */
export function jinaConfigured(
  config: unknown,
  credentialPresent?: Readonly<Record<string, boolean>>,
): boolean {
  const apiKey = parseJinaConfig(config)?.apiKey;
  return (apiKey !== undefined && apiKey !== "") || credentialPresent?.apiKey === true;
}

/** The effective config's API key; throws an `auth` error when none is configured. */
export function apiKeyOf(config: unknown): string {
  const apiKey = parseJinaConfig(config)?.apiKey;
  if (apiKey === undefined || apiKey === "") {
    throw new WebProviderError("Jina is not configured for this organization", { kind: "auth" });
  }
  return apiKey;
}

/** The brokered client and live platform configuration the provider uses for routing. */
export type JinaEnv = {
  net: Pick<ExtensionNet, "fetch">;
  platform: () => unknown;
  /** Present in an isolated revision: claims a reviewed config-backed credential. */
  secrets?: Pick<ExtensionContext["secrets"], "configReference">;
};

/** The id of the reviewed search key placement (`permissions.credentialPlacements`). */
export const JINA_SEARCH_PLACEMENT = "search";
export const JINA_READER_PLACEMENT = "reader";

export const DEFAULTS = { searchUrl: "https://s.jina.ai", readerUrl: "https://r.jina.ai" };
