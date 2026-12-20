import {
  configUrlFetch,
  type ExtensionContext,
  type ExtensionNet,
  ModelError,
  secret,
  ui,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { REGIONS, type Region } from "./tables.js";

/**
 * Deployment config. Every field is overridable by an org (the default). The key is required, so a
 * deployment without one shows the provider as needing configuration rather than as failing to list
 * its models. The platform may leave it empty (the kernel's load gate makes required overridable
 * fields optional for the platform's copy): orgs following the platform then need configuration and
 * are never called, and an org copy brings its own key.
 */
export const DeploymentConfig = z.object({
  apiKey: ui(
    secret(
      z
        .string()
        .min(1)
        .meta({
          purpose: {
            zh: "用百炼 API 密钥验证模型查询、对话、向量和图像生成请求。",
            en: "Authenticate model discovery, chat, embeddings, and image generation with the Bailian API key.",
          },
        }),
    ),
    { label: { zh: "API 密钥", en: "API key" } },
  ),
  region: ui(
    z
      .enum(REGIONS)
      .default("cn-beijing")
      .meta({
        purpose: {
          zh: "选择处理百炼模型请求的阿里云地域。",
          en: "Choose the Alibaba Cloud region that handles Bailian model requests.",
        },
      }),
    {
      label: { zh: "地域", en: "Region" },
    },
  ),
  workspaceId: ui(
    // Becomes part of the host name: letters, digits and dashes only
    z
      .string()
      .refine(
        (id) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(id) && !/^..--/.test(id),
        "The workspace ID must be lowercase. Use 1–63 letters, digits or hyphens, starting and ending with a letter or digit. Positions 3 and 4 cannot both be hyphens.",
      )
      .optional()
      .meta({
        purpose: {
          zh: "确定向哪个百炼业务空间发送模型请求。",
          en: "Select the Bailian workspace that receives model requests.",
        },
      }),
    {
      label: { zh: "业务空间 ID", en: "Workspace ID" },
      help: {
        zh: "业务空间 ID 必须使用小写字母。美国（弗吉尼亚）无需填写，北京地域不填时使用 dashscope.aliyuncs.com，其他地域必填。",
        en: "The workspace ID must be lowercase. It is optional in US (Virginia) and Beijing. Beijing defaults to dashscope.aliyuncs.com.",
      },
    },
  ),
});

/**
 * The schema a call's config is read with: the key may be absent (a platform config that leaves it
 * to the orgs), which is `auth` before any request rather than an invalid config.
 */
export const CallConfig = DeploymentConfig.partial({ apiKey: true });
export const PublicConfig = DeploymentConfig.omit({ apiKey: true });

/**
 * Defaults the provider is built with (from `ctx.config` at setup), used only without
 * `opts.config`.
 */
export interface BailianDefaults {
  configReference?: ExtensionContext["secrets"]["configReference"];
  /** The platform region and workspace, read at call time for network scoping. */
  platform?: (() => Pick<BailianDefaults, "region" | "workspaceId">) | undefined;
  apiKey?: string | undefined;
  region?: Region | undefined;
  workspaceId?: string | undefined;
  /**
   * The API origin, for tests (a fake server). Not a config field, so neither the platform nor an
   * org can set it; it replaces the origin derived from region and workspace.
   */
  baseUrl?: string | undefined;
  /**
   * Extra origins result images may be downloaded from, for tests (a fake image server). Not a
   * config field; without it only https hosts under `aliyuncs.com` are downloaded from.
   */
  downloadOrigins?: string[] | undefined;
}

/** Where and with which key one call goes. */
export interface Target {
  apiKey: string | undefined;
  request(
    id: "catalog" | "stream-model" | "text" | "multimodal" | "embed" | "image" | "submit" | "poll",
  ): typeof fetch;
  baseUrl: string;
  http: typeof fetch;
}

/**
 * The API origin of a region. `us-east-1` has one shared host without a workspace; the other
 * regions use the workspace host `https://{workspaceId}.{region}.maas.aliyuncs.com`. Without a
 * workspace, Beijing falls back to the shared domain `dashscope.aliyuncs.com`, which lists, chats
 * and embeds with a Beijing key (live 2026-11-08). The international shared domain could not be
 * checked (no Singapore key), so the other regions require the workspace id.
 */
export function baseUrlFor(region: Region, workspaceId: string | undefined): string {
  if (region === "us-east-1") return "https://dashscope-us.aliyuncs.com";
  if (workspaceId !== undefined && workspaceId !== "") {
    return `https://${workspaceId}.${region}.maas.aliyuncs.com`;
  }
  if (region === "cn-beijing") return "https://dashscope.aliyuncs.com";
  throw new ModelError("invalid_request", `Bailian: workspaceId is required for ${region}`);
}

/**
 * A cleared field may arrive as "" (or blanks): an empty `apiKey` is a missing key (`auth`), an
 * empty `workspaceId` an absent one, an empty `region` the default.
 */
function withoutEmptyFields(config: unknown): unknown {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return config;
  return Object.fromEntries(
    Object.entries(config).filter(([, v]) => !(typeof v === "string" && v.trim() === "")),
  );
}

/**
 * The key and origin of one call. The config is resolved as a whole, never per field: with
 * `opts.config` (the org's effective config; an org's copy deliberately comes without the
 * platform's secrets) only its values count, so the platform key never reaches a host derived
 * from an org's region or workspace. The setup defaults serve only a call without a config (the
 * conformance suite). No key is `auth`, before any request.
 */
export function resolveTarget(
  defaults: BailianDefaults,
  config: unknown,
  net: Pick<ExtensionNet, "fetch">,
  orgId?: string,
  credentialPresent?: Readonly<Record<string, boolean>>,
): Target {
  const reference = defaults.configReference;
  let apiKey: string | undefined;
  let region: Region;
  let workspaceId: string | undefined;
  if (config === undefined) {
    if (!reference) apiKey = defaults.apiKey;
    workspaceId = defaults.workspaceId;
    region = defaults.region ?? "cn-beijing";
  } else {
    // Parse public fields before enumerating values, so the isolated path never evaluates a secret getter.
    const parsed = reference
      ? PublicConfig.safeParse(config)
      : CallConfig.safeParse(withoutEmptyFields(config));
    if (!parsed.success) {
      throw new ModelError("invalid_request", "Bailian: the extension config is invalid");
    }
    const cfg: z.infer<typeof CallConfig> = parsed.data;
    ({ region, workspaceId } = cfg);
    if (!reference) apiKey = cfg.apiKey;
  }
  if (reference ? !credentialPresent?.apiKey : !apiKey) {
    throw new ModelError("auth", "Bailian: no API key is configured");
  }
  const baseUrl = defaults.baseUrl ?? baseUrlFor(region, workspaceId);
  const platformConfig = defaults.platform?.() ?? defaults;
  const platformRegion = platformConfig.region ?? "cn-beijing";
  const platformWorkspace = platformConfig.workspaceId;
  const platform =
    defaults.baseUrl ??
    (platformRegion === "cn-beijing" || platformRegion === "us-east-1" || platformWorkspace
      ? baseUrlFor(platformRegion, platformWorkspace)
      : undefined);
  const scope = { url: baseUrl, platform, orgId };
  const http = configUrlFetch(net, scope);
  return {
    apiKey,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    // Result downloads always use the unauthenticated transport.
    http,
    request(id) {
      if (!reference) return http;
      return configUrlFetch(
        {
          async fetch(url, init, options) {
            return net.fetch(url, init, { ...options, secretRef: await reference(id) });
          },
        },
        scope,
      );
    },
  };
}
