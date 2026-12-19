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
 * cloud network (`OperationRules.publicNetwork`) decides, never a deployment key.
 */
export const DeploymentConfig = platformOnly(
  z.strictObject(
    {
      /** E2B API key（`e2b_…`）。 */
      apiKey: ui(secret(z.string().min(1)), { label: { zh: "API 密钥", en: "API key" } }).meta({
        purpose: {
          zh: "向 E2B 验证平台管理虚拟机和模板的请求。",
          en: "Authenticates the platform's E2B requests to manage virtual machines and templates.",
        },
      }),
      /** 控制面 API 地址；不填为 `https://api.<domain>`。自托管 E2B 填自己的地址。 */
      apiUrl: ui(z.url({ protocol: /^https?$/ }).optional(), {
        label: { zh: "接口地址", en: "API URL" },
      }).meta({
        purpose: {
          zh: "指定平台用于管理 E2B 虚拟机和模板的控制面地址。",
          en: "Selects the E2B control-plane endpoint for managing virtual machines and templates.",
        },
      }),
      /** 沙箱域名（envd 地址为 `https://49983-<沙箱 id>.<domain>`）；API 返回了沙箱自己的域名时以返回的为准。 */
      domain: ui(
        z
          .string()
          // a refinement, not a pattern: the isolated tier's deployment config gate accepts only
          // its own patterns (P5.1, capybara-hq/core#1519); the plugin still checks the value
          .refine((value) => HOSTNAME_RE.test(value), {
            message: "domain must be a lowercase hostname such as e2b.app",
          })
          .default("e2b.app"),
        { label: { zh: "沙箱域名", en: "Sandbox domain" } },
      ).meta({
        purpose: {
          zh: "指定 E2B 的域名，用于定位默认控制面和虚拟机内的服务。",
          en: "Specifies the E2B domain used to locate the default control plane and VM services.",
        },
      }),
      /**
       * Template name or id. Unset: the plugin builds the template `capybara-sandbox-<tag>` from the
       * published sandbox image on first use and reuses it (README "Template").
       */
      template: ui(z.string().min(1).optional(), { label: { zh: "模板", en: "Template" } }).meta({
        purpose: {
          zh: "指定创建智能体设备时使用的 E2B 虚拟机模板。",
          en: "Selects the E2B virtual machine template for new agent devices.",
        },
      }),
      /**
       * 沙箱的超时（秒，默认 3600）：到点 E2B 自动暂停（不是删除）沙箱，文件保留。内核每次用沙箱时把它往后推，
       * 长命令会按命令超时再加余量推后；空闲休眠与过期销毁由内核负责。
       */
      timeoutSeconds: ui(z.number().int().min(60).max(MAX_TIMEOUT_SECONDS).default(3600), {
        label: { zh: "沙箱超时", en: "Sandbox timeout" },
      }).meta({
        purpose: {
          zh: "规定 E2B 自动暂停设备前的运行时限，暂停后保留文件。",
          en: "Sets how long an E2B device runs before E2B pauses it and preserves its files.",
        },
      }),
      /**
       * Whether E2B supports a per-domain network allowlist (E2B cloud: yes). `false` (self-hosted
       * versions without it) degrades an allowlist to no network with a warning. `open-public` does
       * not depend on it (internet access with the local ranges denied).
       */
      domainAllowlist: ui(z.boolean().default(true), {
        label: { zh: "按域名出站白名单", en: "Domain egress allowlist" },
      }).meta({
        purpose: {
          zh: "告诉平台该 E2B 部署能否按域名限制设备的出站访问。",
          en: "Tells the platform whether the E2B deployment can restrict outbound device traffic by domain.",
        },
      }),
    },
    {
      // removed keys fail with a pointer to the network policy (pre-0.1.0: no compatibility layer)
      error: (iss) =>
        iss.code === "unrecognized_keys" &&
        (iss.keys.includes("openEgress") || iss.keys.includes("allowOpenEgress"))
          ? 'openEgress / allowOpenEgress were removed: the org cloud network decides (open-public or an allowlist, sent as OperationRules.publicNetwork); see the device-e2b README "Network policy".'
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
 * `device-provider@2`: one E2B sandbox per device. The file system is the sandbox kept paused
 * without memory; an instance is the same sandbox resumed (connect), dropped again by pausing.
 */
const plugin = defineExtension({
  name: "device-e2b",
  version: "0.1.0-rc.44",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: DEVICE_PROVIDER_EXTENSION_POINT,
      purpose: {
        zh: "通过 E2B 管理智能体设备的虚拟机和持久文件，并在虚拟机中执行命令、传输文件和连接设备服务。",
        en: "Uses E2B to manage agent devices' virtual machines and persistent files, run commands, transfer files, and connect to device services.",
      },
    },
  ],
  permissions: {
    net: {
      privateEndpoints: [
        {
          alias: "e2b",
          purpose: {
            zh: "在平台把 E2B 接口地址配置为自建的内网服务时，经运维方配置的 e2b 端点别名访问它。",
            en: "Reach a self-hosted E2B API through the operator's e2b alias when the platform points its endpoint at a private address.",
          },
        },
      ],
    },
  },
  migrations: {
    path: "../migrations",
    tables: [
      {
        value: "instances",
        purpose: {
          en: "Binds each E2B sandbox to the device and deployment that created it",
          zh: "保存 E2B 沙箱与设备和平台的绑定关系",
        },
      },
      {
        value: "commands",
        purpose: {
          en: "Keeps command tags and pending stops across pauses and replica restarts",
          zh: "保存命令标识与待执行的停止请求，暂停和副本重启后仍有效",
        },
      },
      {
        value: "stop_receipts",
        purpose: {
          en: "Preserves exact stop acknowledgements after command history is pruned",
          zh: "清理命令历史后，保留每个已停止命令的确认记录",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    ctx.provide(
      DEVICE_PROVIDER_EXTENSION_POINT,
      createE2BSandbox(providerConfig(ctx.config as z.output<typeof DeploymentConfig>), {
        db: () => ctx.db,
        fetch: ctx.net.fetch,
        log: ctx.log,
        signal: ctx.signal,
      }),
    );
  },
});
export default plugin;
