import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  type DeviceProvider,
  defineExtension,
  platformOnly,
  ui,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

// The isolated schema admits only kernel-owned patterns. Export the declarative bounds,
// refine here for local validation and leave authoritative checking to the host transport.
const IMAGE_REF =
  /^(?:[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[0-9a-f]{64}$/;
/** An IPv4 or IPv6 CIDR (`203.0.113.0/24`, `2001:db8::/32`); a single address is `/32` or `/128`. */
const isCidr = (v: string) => z.cidrv4().safeParse(v).success || z.cidrv6().safeParse(v).success;

export const DeploymentConfig = platformOnly(
  z
    .object({
      sandboxImage: ui(
        z
          .string()
          .min(73)
          .max(327)
          .refine((image) => IMAGE_REF.test(image), "Use a repository pinned by SHA-256 digest")
          .optional(),
        { label: { en: "Sandbox image by digest", zh: "沙箱镜像（摘要）" } },
      ).meta({
        purpose: {
          en: "Selects a digest-pinned sandbox image for offline deployments.",
          zh: "选择离线部署使用的固定摘要沙箱镜像。",
        },
      }),
      /**
       * The deployment's own addresses (its public or corporate ranges, IPv4 / IPv6 CIDRs) the
       * egress proxy refuses in every mode, on top of the private, loopback, link-local, CGNAT,
       * metadata and reserved ranges it always refuses.
       */
      deniedCidrs: ui(
        z
          .array(
            z.string().refine(isCidr, {
              message:
                "deniedCidrs entries must be IPv4 or IPv6 CIDRs such as 203.0.113.0/24 or 2001:db8::/32",
            }),
          )
          .max(64)
          .optional(),
        {
          label: { zh: "额外拒绝的地址段", en: "Extra denied address ranges" },
          help: {
            zh: "部署自身的公网或办公网地址段（CIDR，如 203.0.113.0/24）；出站代理在所有模式下都拒绝连接这些地址，另外始终拒绝内网、本机、链路本地、CGNAT 与云元数据地址。",
            en: "The deployment's own public or corporate ranges (CIDRs such as 203.0.113.0/24); the egress proxy refuses them in every mode, on top of the private, loopback, link-local, CGNAT and cloud metadata addresses it always refuses.",
          },
        },
      ).meta({
        purpose: {
          zh: "配置设备出站代理在所有网络模式下都拒绝连接的额外地址段。",
          en: "Adds address ranges the device egress proxy blocks in every network mode.",
        },
      }),
      /**
       * Refuse the open public network (default `false`): locked-down deployments refuse every
       * call whose rules carry the open public network, with an error naming this setting. The
       * org's cloud network then has to be the allowlist.
       */
      refuseOpenNetwork: ui(z.boolean().default(false), {
        label: { zh: "拒绝开放网络", en: "Refuse open network" },
        help: {
          zh: "开启后，有效网络为开放（任意公网主机、挡住内网与本机地址）的设备无法创建或更新，错误会指出本设置；适合只允许白名单的部署。",
          en: "When on, a device whose effective network is open-public (any public host, private and loopback addresses refused) cannot be created or updated; the error names this setting. For deployments that only allow the allowlist.",
        },
      }).meta({
        purpose: {
          zh: "要求设备使用域名白名单等受限网络，拒绝开放公网访问模式。",
          en: "Requires restricted device network policies by refusing open public access mode.",
        },
      }),
    })
    .strict(),
);

/** Only the kernel transport may perform work, including in device-only placement. */
async function refuse(): Promise<never> {
  throw new Error("Kubernetes device work requires the kernel Kubernetes transport.");
}

export function createKubernetesSandbox(): DeviceProvider {
  return {
    declarations: {
      owner: false,
      outsideSandbox: false,
      privateHosts: false,
      egressAllowlist: true,
      hostServices: false,
    },
    async report(_device, signal) {
      signal.throwIfAborted();
      return {
        revision: plugin.version,
        description: {
          en: "A Kubernetes pod with persistent workspace files.",
          zh: "Kubernetes 容器组，工作区文件保存在持久卷上。",
        },
        home: null,
        limits: [],
        reset: true,
      };
    },
    // Both switches are permanently off for this non-owner provider.
    async lowerCeiling(_device, { epoch, revision }, signal) {
      signal.throwIfAborted();
      return { epoch, revision, outsideSandbox: false, hostServices: false };
    },
    createFileSystem: refuse,
    destroyFileSystem: refuse,
    destroyFileSystemByName: refuse,
    create: refuse,
    resume: refuse,
    suspend: refuse,
    destroy: refuse,
    destroyByName: refuse,
    exec: refuse,
    startBackground: refuse,
    backgroundStatus: refuse,
    backgroundTail: refuse,
    kill: refuse,
    readFile: refuse,
    writeFile: refuse,
    stat: refuse,
    list: refuse,
    scan: refuse,
    syncServiceNetwork: refuse,
  };
}

const plugin = defineExtension({
  name: "device-kubernetes",
  version: "0.1.0-rc.0",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: DEVICE_PROVIDER_EXTENSION_POINT,
      purpose: {
        zh: "为智能体设备创建和运行 Kubernetes 沙箱，保留设备文件。",
        en: "Registers Kubernetes devices with persistent files for the kernel transport.",
      },
    },
  ],
  permissions: {},
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, createKubernetesSandbox());
  },
});

export default plugin;
