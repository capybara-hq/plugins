import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  defineExtension,
  platformOnly,
  secret,
  ui,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TEMPLATE = /^[a-z0-9][a-z0-9_-]{0,127}$/;

// Export declarative fields to the isolated host. The kernel repeats these checks
// against its own schema before using the credential.
export const DeploymentConfig = platformOnly(
  z.strictObject({
    apiKey: ui(secret(z.string().min(1)), { label: { zh: "API 密钥", en: "API key" } }).meta({
      purpose: {
        zh: "向 E2B 验证平台管理虚拟机和模板的请求。",
        en: "Authenticates the platform's E2B requests to manage virtual machines and templates.",
      },
    }),
    apiUrl: ui(
      z.url().refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return (
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          url.pathname === "/" &&
          !value.includes("?") &&
          !value.includes("#")
        );
      }, "Use an HTTPS origin without credentials, path, query or fragment"),
      {
        label: { zh: "接口地址", en: "API URL" },
      },
    ).meta({
      purpose: {
        zh: "指定平台用于管理 E2B 虚拟机和模板的控制面地址。",
        en: "Selects the E2B control-plane endpoint for managing virtual machines and templates.",
      },
    }),
    domain: ui(
      z.string().refine((value) => HOSTNAME.test(value), "Use a lowercase sandbox domain"),
      { label: { zh: "沙箱域名", en: "Sandbox domain" } },
    ).meta({
      purpose: {
        zh: "指定 E2B 的域名，用于定位虚拟机内的服务。",
        en: "Specifies the E2B domain used to locate the VM services.",
      },
    }),
    template: ui(
      z.string().refine((value) => TEMPLATE.test(value), "Use a reviewed E2B template alias"),
      { label: { zh: "模板", en: "Template" } },
    ).meta({
      purpose: {
        zh: "在“沙箱模板”中构建后自动填入别名，供新设备使用。使用启动配置时，请手动填写已验证的私有模板别名。",
        en: "Building under Sandbox template fills this alias for new devices. For startup configuration, enter the verified private template alias manually.",
      },
    }),
    timeoutSeconds: ui(z.number().int().min(60).max(86400), {
      label: { zh: "沙箱超时", en: "Sandbox timeout" },
    }).meta({
      purpose: {
        zh: "规定 E2B 自动暂停设备前的运行时限，暂停后保留文件。",
        en: "Sets how long an E2B device runs before E2B pauses it and preserves its files.",
      },
    }),
    domainAllowlist: ui(z.boolean(), {
      label: { zh: "按域名出站白名单", en: "Domain egress allowlist" },
    }).meta({
      purpose: {
        zh: "告诉平台该 E2B 部署能否按域名限制设备的出站访问。",
        en: "Tells the platform whether the E2B deployment can restrict outbound device traffic by domain.",
      },
    }),
  }),
);

const plugin = defineExtension({
  name: "device-e2b",
  version: "0.1.0-rc.49",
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
  // The package review includes tables created by historical migrations, even
  // though 0004 drops them after the in-process revisions have drained.
  migrations: {
    path: "../migrations",
    tables: [
      {
        value: "commands",
        purpose: {
          en: "Removes the in-process provider's command history.",
          zh: "删除旧版进程内提供方的命令历史。",
        },
      },
      {
        value: "instances",
        purpose: {
          en: "Removes the in-process provider's sandbox bindings.",
          zh: "删除旧版进程内提供方的沙箱绑定。",
        },
      },
      {
        value: "stop_receipts",
        purpose: {
          en: "Removes the in-process provider's stop receipts.",
          zh: "删除旧版进程内提供方的停止回执。",
        },
      },
    ],
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    // Refuse registration without reading a credential, even if its value is undefined.
    if (
      typeof ctx.config !== "object" ||
      ctx.config === null ||
      Object.hasOwn(ctx.config, "apiKey")
    )
      throw new Error("E2B requires a brokered child config without apiKey");
    ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, {
      transport: "e2b",
      declarations: {
        owner: false,
        outsideSandbox: false,
        privateHosts: false,
        egressAllowlist: true,
        hostServices: false,
      },
    });
  },
});
export default plugin;
