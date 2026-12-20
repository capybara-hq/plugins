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
const NETWORK_NAME = /^cap-[a-z0-9][a-z0-9_.-]{0,62}$/;
const IMAGE_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/;

/** An IPv4 or IPv6 CIDR (`203.0.113.0/24`, `2001:db8::/32`); a single address is `/32` or `/128`. */
const isCidr = (v: string) => z.cidrv4().safeParse(v).success || z.cidrv6().safeParse(v).success;

export const DeploymentConfig = platformOnly(
  z
    .object({
      /**
       * Container runtime: gVisor's runsc (default; it must be registered in the Docker daemon),
       * or runc as an explicit opt-out, under which every device shares the host kernel.
       */
      runtime: ui(z.enum(["runc", "runsc"]).default("runsc"), {
        label: { zh: "容器运行时", en: "Container runtime" },
        help: {
          zh: "默认 runsc（gVisor），需先在 Docker 守护进程中注册；runc 让所有设备共用宿主机内核，一个内核漏洞即可跨组织，只在单组织或可信部署中选择。",
          en: "Default runsc (gVisor), which must be registered in the Docker daemon first. Under runc every device shares the host kernel, so one kernel exploit crosses organizations: choose it only for a single-organization or trusted deployment.",
        },
      }).meta({
        purpose: {
          zh: "指定 Docker 使用 runc 或 gVisor 来运行设备容器。",
          en: "Selects runc or gVisor as the runtime for Docker device containers.",
        },
      }),
      /**
       * The shared sandbox network: every egress proxy joins it for its outbound leg; created as a
       * bridge with container-to-container traffic disabled when it does not exist. It must start
       * with `cap-` (the socket proxy only admits such network names).
       */
      network: ui(
        z
          .string()
          .min(5)
          .max(67)
          .refine((name) => NETWORK_NAME.test(name), {
            message:
              "Use cap- followed by 1 to 63 lowercase letters, digits, dots, underscores or hyphens, starting with a letter or digit",
          })
          .default("cap-sandbox"),
        { label: { zh: "沙箱网络", en: "Sandbox network" } },
      ).meta({
        purpose: {
          zh: "指定设备出站代理用于连接外部地址的 Docker 网络。",
          en: "Selects the Docker network the device egress proxies use to reach external addresses.",
        },
      }),
      sandboxImage: ui(
        z
          .string()
          .min(73)
          .refine((image) => IMAGE_REF.test(image), "Use a repository pinned by SHA-256 digest")
          .optional(),
        { label: { en: "Sandbox image by digest", zh: "沙箱镜像（摘要）" } },
      ).meta({
        purpose: {
          en: "Selects a digest-pinned sandbox image for offline deployments.",
          zh: "选择离线部署使用的固定摘要沙箱镜像。",
        },
      }),
      /** Driver of the workspace volume (only a driver with a `size` option limits disk); unset = local. */
      volumeDriver: ui(
        z
          .string()
          .min(1)
          .max(128)
          .refine((driver) => /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(driver))
          .optional()
          .overwrite((driver) => (driver === "local" ? undefined : driver)),
        {
          label: { zh: "卷驱动", en: "Volume driver" },
        },
      ).meta({
        purpose: {
          zh: "选择用于保存工作区文件并应用存储配额的 Docker 卷驱动。",
          en: "Selects the Docker volume driver that stores workspace files and applies the disk quota.",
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
  throw new Error("Docker device work requires the kernel Docker transport.");
}

export function createDockerSandbox(): DeviceProvider {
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
          en: "A Docker container with persistent files on a volume.",
          zh: "Docker 容器，文件保存在卷上。",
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
    serviceStatus: refuse,
    ensureService: refuse,
    stopService: refuse,
    serviceRequest: refuse,
    openStream: refuse,
    syncServiceNetwork: refuse,
  };
}

const plugin = defineExtension({
  name: "device-docker",
  version: "0.1.0-rc.45",
  sdk: "^0.1.0-rc.130",
  provides: [
    {
      value: DEVICE_PROVIDER_EXTENSION_POINT,
      purpose: {
        zh: "为智能体设备创建和运行 Docker 沙箱，保留设备文件。",
        en: "Registers Docker devices with persistent files for the kernel transport.",
      },
    },
  ],
  permissions: {},
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    ctx.provide(DEVICE_PROVIDER_EXTENSION_POINT, createDockerSandbox());
  },
});

export default plugin;
