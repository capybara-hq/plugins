import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  defineExtension,
  platformOnly,
  secret,
  ui,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import {
  createE2BSandbox,
  type E2BSandboxConfig,
  HOSTNAME_RE,
  publishedImage,
} from "./provider.js";

export {
  createE2BSandbox,
  decodeOutput,
  type E2BSandboxConfig,
  type E2BSandboxTestOptions,
  execArgs,
  exitCodeOf,
  IN_SANDBOX_GRACE_SECONDS,
  METADATA_NAME,
  publishedImage,
  templateAlias,
} from "./provider.js";

/** E2B 沙箱的最长存活时间（秒，Pro 套餐的连续运行上限 24 小时）。 */
const MAX_TIMEOUT_SECONDS = 86_400;

/**
 * The deployment config (one per deployment). Strict: extra keys are errors, so the test-only
 * options ({@link E2BSandboxTestOptions}) can never be set from plugin config. The removed
 * `openEgress` / `allowOpenEgress` keys fail with a pointer to the network policy: the org's
 * cloud network (`limits.network`) decides, never a deployment key.
 */
export const DeploymentConfig = platformOnly(
  z.strictObject(
    {
      /** E2B API key（`e2b_…`）。 */
      apiKey: ui(secret(z.string().min(1)), { label: { zh: "API 密钥", en: "API key" } }),
      /** 控制面 API 地址；不填为 `https://api.<domain>`。自托管 E2B 填自己的地址。 */
      apiUrl: ui(z.url({ protocol: /^https?$/ }).optional(), {
        label: { zh: "接口地址", en: "API URL" },
      }),
      /** 沙箱域名（envd 地址为 `https://49983-<沙箱 id>.<domain>`）；API 返回了沙箱自己的域名时以返回的为准。 */
      domain: ui(
        z
          .string()
          .regex(HOSTNAME_RE, {
            message: "domain must be a lowercase hostname such as e2b.app",
          })
          .default("e2b.app"),
        { label: { zh: "沙箱域名", en: "Sandbox domain" } },
      ),
      /**
       * Template name or id. Unset: the plugin builds the template `capybara-sandbox-<tag>` from the
       * published sandbox image on first use and reuses it (README "Template").
       */
      template: ui(z.string().min(1).optional(), { label: { zh: "模板", en: "Template" } }),
      /**
       * 沙箱的超时（秒，默认 3600）：到点 E2B 自动暂停（不是删除）沙箱，文件保留。内核每次用沙箱时把它往后推，
       * 长命令会按命令超时再加余量推后；空闲休眠与过期销毁由内核负责。
       */
      timeoutSeconds: ui(z.number().int().min(60).max(MAX_TIMEOUT_SECONDS).default(3600), {
        label: { zh: "沙箱超时", en: "Sandbox timeout" },
      }),
      /**
       * Whether E2B supports a per-domain network allowlist (E2B cloud: yes). `false` (self-hosted
       * versions without it) degrades an allowlist to no network with a warning. `open-public` does
       * not depend on it (internet access with the local ranges denied).
       */
      domainAllowlist: ui(z.boolean().default(true), {
        label: { zh: "按域名出站白名单", en: "Domain egress allowlist" },
      }),
    },
    {
      // removed keys fail with a pointer to the network policy (pre-0.1.0: no compatibility layer)
      error: (iss) =>
        iss.code === "unrecognized_keys" &&
        (iss.keys.includes("openEgress") || iss.keys.includes("allowOpenEgress"))
          ? 'openEgress / allowOpenEgress were removed: the org cloud network decides (open-public or an allowlist, sent as limits.network); see the device-e2b README "Network policy".'
          : undefined,
    },
  ),
);

/**
 * The provider config from the deployment config: the template, when not set, is built from the
 * image published with `version` (the extension manifest's version, kept equal to package.json by
 * `capybara-plugin sync-versions`; device-docker shares it, a changesets `fixed` group).
 */
export function providerConfig(
  c: z.output<typeof DeploymentConfig>,
  version: string = plugin.version,
): E2BSandboxConfig {
  return { ...c, defaultImage: publishedImage(version), version };
}

/**
 * `device-provider@1`: one E2B sandbox per device. The file system is the sandbox kept paused
 * without memory; an instance is the same sandbox resumed (connect), dropped again by pausing.
 */
const plugin = defineExtension({
  name: "device-e2b",
  version: "0.1.0-rc.37",
  sdk: "^0.1.0-rc.102",
  provides: [
    {
      value: DEVICE_PROVIDER_EXTENSION_POINT,
      purpose: {
        zh: "通过 E2B 管理智能体设备的虚拟机和持久文件，并在虚拟机中执行命令、传输文件和连接设备服务。",
        en: "Uses E2B to manage agent devices' virtual machines and persistent files, run commands, transfer files, and connect to device services.",
      },
    },
  ],
  permissions: {},
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    ctx.provide(
      DEVICE_PROVIDER_EXTENSION_POINT,
      createE2BSandbox(providerConfig(ctx.config as z.output<typeof DeploymentConfig>), {
        fetch: ctx.net.fetch,
        log: ctx.log,
        signal: ctx.signal,
      }),
    );
  },
});
export default plugin;
