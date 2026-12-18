import {
  type BrokeredObjectStore,
  defineExtension,
  OBJECT_STORE_EXTENSION_POINT,
  platformOnly,
  type StorageInstruction,
  type StorageProgress,
  type StorageStep,
  secret,
  ui,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/** 部署级配置：一个部署一个桶（键前缀由内核加）。 */
const DeploymentConfig = platformOnly(
  z.object({
    /** S3 兼容服务的地址（如 MinIO `http://minio:9000`）；不填用 AWS S3 的区域端点。 */
    endpoint: ui(
      z
        .string()
        .url()
        .optional()
        .meta({
          purpose: {
            zh: "指定平台读写存储桶时连接的 S3 兼容服务地址。",
            en: "Choose the S3-compatible endpoint the platform connects to for bucket operations.",
          },
        }),
      { label: { zh: "服务地址", en: "Endpoint" } },
    ),
    region: ui(
      z
        .string()
        .min(1)
        .meta({
          purpose: {
            zh: "选择平台向 S3 发送请求时使用的区域和签名范围。",
            en: "Choose the region and signing scope for the platform’s S3 requests.",
          },
        }),
      { label: { zh: "区域", en: "Region" } },
    ),
    bucket: ui(
      z
        .string()
        .min(1)
        .meta({
          purpose: {
            zh: "指定保存平台文件的存储桶。",
            en: "Choose the bucket that stores platform files.",
          },
        }),
      { label: { zh: "存储桶", en: "Bucket" } },
    ),
    accessKeyId: ui(
      secret(
        z
          .string()
          .min(1)
          .meta({
            purpose: {
              zh: "标识负责读写配置存储桶和生成签名链接的存储账号。",
              en: "Identify the storage credential used for bucket operations and presigned URLs.",
            },
          }),
      ),
      {
        label: { zh: "访问密钥 ID", en: "Access key ID" },
      },
    ),
    secretAccessKey: ui(
      secret(
        z
          .string()
          .min(1)
          .meta({
            purpose: {
              zh: "使用密钥为存储桶请求及临时上传、下载链接签名。",
              en: "Use the secret key to sign bucket requests and temporary upload and download links.",
            },
          }),
      ),
      {
        label: { zh: "访问密钥", en: "Secret access key" },
      },
    ),
    /** 路径风格访问（`<endpoint>/<bucket>/<key>`）；MinIO、Ceph 等一般要开。 */
    forcePathStyle: ui(
      z
        .boolean()
        .default(false)
        .meta({
          purpose: {
            zh: "按存储服务的要求，将桶名放在请求路径或主机名中。",
            en: "Put the bucket name in the request path or hostname as required by the storage service.",
          },
        }),
      {
        label: { zh: "路径风格访问", en: "Path-style access" },
      },
    ),
    /**
     * 浏览器可达的地址：预签名 URL 用它签名（主机名参与签名，不能事后替换）。
     * 内核经内网地址 `endpoint` 访问存储、浏览器经公网地址直传时填写；不填用 `endpoint`。
     */
    publicEndpoint: ui(
      z
        .string()
        .url()
        .optional()
        .meta({
          purpose: {
            zh: "为浏览器直传和下载签发用户可以访问的存储链接。",
            en: "Sign browser upload and download links using the storage endpoint that users can reach.",
          },
        }),
      {
        label: { zh: "公网地址", en: "Public endpoint" },
      },
    ),
  }),
);

export type S3StoreConfig = z.input<typeof DeploymentConfig>;

/** The operations `execute` receives (`uri` is answered by {@link BrokeredObjectStore.uri}). */
type Operation = Parameters<BrokeredObjectStore["execute"]>[0];

/** The only config the host hands `uri`: the bucket that names the object. */
const UriConfig = z.object({ bucket: z.string().min(1) });

/**
 * The brokered S3 store (`transport: "s3"`): the plugin only sequences the steps of each operation;
 * the kernel's isolated host signs and performs every S3 request with the reviewed deployment
 * config through this plugin's `ctx.net` (the `object-store` private endpoint alias). The plugin
 * holds no S3 client, credential, signed URL or upload form, and never chooses a step's arguments.
 *
 * `config` reads the config the host passes with the current call: the child sees no deployment
 * snapshot, only the bucket while it answers `uri`.
 */
export function createBrokeredS3Store(config: () => unknown): BrokeredObjectStore {
  return {
    transport: "s3",
    async execute(operation, step, signal) {
      /** One step, refused once the call is aborted (before and after the host performs it). */
      const next = async (action: StorageStep): Promise<StorageProgress> => {
        signal.throwIfAborted();
        const progress = await step(action);
        signal.throwIfAborted();
        return progress;
      };
      return sequence(operation, next);
    },
    /**
     * The object's canonical URI (`s3://<bucket>/<key>`): unsigned and stable, no credentials. The
     * host accepts only exactly this form for its reviewed bucket.
     */
    async uri(key) {
      return `s3://${UriConfig.parse(config()).bucket}/${key}`;
    },
  };
}

/** The step sequence of one operation; resolves with the host's terminal instruction. */
async function sequence(
  operation: Operation,
  next: (action: StorageStep) => Promise<StorageProgress>,
): Promise<StorageInstruction> {
  switch (operation.method) {
    case "deletePrefix":
      // list a page (at most 1000 keys), delete it, repeat until the listing comes back empty
      for (;;) {
        const listed = await next("listForDeletion");
        if (listed.done) return listed.instruction;
        const deleted = await next("deletePage");
        if (deleted.done) throw new Error("object-store-s3: deletePage ended the operation early");
      }
    case "put":
      if (operation.size === undefined) {
        // unknown size: a multipart upload; a part count of zero means the body has ended
        const begun = await next("beginMultipart");
        if (begun.done) throw new Error("object-store-s3: beginMultipart ended the upload early");
        for (;;) {
          const part = await next("uploadPart");
          if (part.done) throw new Error("object-store-s3: uploadPart ended the upload early");
          if (part.count === 0) break;
        }
        return terminal(await next("completeMultipart"), "completeMultipart");
      }
      return terminal(await next("put"), "put");
    default:
      return terminal(await next(operation.method), operation.method);
  }
}

function terminal(progress: StorageProgress, action: StorageStep): StorageInstruction {
  if (!progress.done) throw new Error(`object-store-s3: ${action} did not complete the operation`);
  return progress.instruction;
}

/**
 * Object storage (`object-store@1`) on any S3-compatible service: AWS S3, MinIO, Ceph, SeaweedFS,
 * and the S3-compatible interfaces of Alibaba Cloud OSS and Volcengine TOS. Single-select and
 * brokered: extensions use it through the kernel's `ctx.storage`, and the kernel adds key prefixes
 * and org isolation.
 */
export default defineExtension({
  name: "object-store-s3",
  version: "0.1.0-rc.17",
  sdk: "^0.1.0-rc.135",
  // Runs isolated: the kernel's host performs every S3 request (permission catalog 15).
  provides: [
    {
      value: OBJECT_STORE_EXTENSION_POINT,
      purpose: {
        zh: "用配置的 S3 兼容存储桶保存平台文件，读取和删除对象，并生成短期上传和下载链接。",
        en: "Store platform files in the configured S3-compatible bucket, read and delete objects, and issue short-lived upload and download links.",
      },
    },
  ],
  permissions: {
    net: {
      privateEndpoints: [
        {
          alias: "object-store",
          purpose: {
            zh: "在平台把对象存储端点配置为内网地址时，经运维方配置的 object-store 端点别名访问它。",
            en: "Reach the object storage endpoint through the operator's object-store alias when the platform points it at a private address.",
          },
        },
      ],
    },
  },
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    ctx.provide(
      OBJECT_STORE_EXTENSION_POINT,
      createBrokeredS3Store(() => ctx.config),
    );
  },
});
