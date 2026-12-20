import {
  type ArkDiscovery,
  type ArkDiscoveryResult,
  type ArkEndpointPage,
  ModelError,
  type ModelErrorKind,
  type SetupCheckArgs,
  type SetupCheckResult,
} from "@capybara-hq/plugin-sdk";

type Failure = Extract<ArkDiscoveryResult, { ok: false }>["reason"];
export type ArkEndpoint = Extract<ArkDiscoveryResult, { ok: true }>["Result"]["Items"][number];

const kinds = {
  management_access_denied: "auth",
  management_refused: "invalid_request",
  management_transport: "network",
  management_unavailable: "server",
  management_vendor_error: "server",
  management_invalid_response: "server",
} as const satisfies Record<Failure, ModelErrorKind>;

// The broker binds each page to the invocation. Never expose an exception or its cause.
async function page(discovery: ArkDiscovery, body: ArkEndpointPage): Promise<ArkDiscoveryResult> {
  try {
    return await discovery.listEndpoints(body);
  } catch {
    return { ok: false, reason: "management_transport" };
  }
}

const PAGE_SIZE = 100;
const MAX_PAGES = 50;

export async function listEndpoints(
  discovery: ArkDiscovery,
  signal?: AbortSignal,
): Promise<ArkEndpoint[]> {
  const endpoints: ArkEndpoint[] = [];
  for (let n = 1; n <= MAX_PAGES; n++) {
    if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
    const response = await page(discovery, { PageNumber: n, PageSize: PAGE_SIZE });
    if (signal?.aborted) throw new ModelError("aborted", "Request aborted");
    if (!response.ok) throw new ModelError(kinds[response.reason], response.reason);
    const { Items, TotalCount } = response.Result;
    endpoints.push(...Items);
    if (Items.length < PAGE_SIZE || (TotalCount !== undefined && endpoints.length >= TotalCount))
      break;
  }
  return endpoints;
}

export async function checkEndpoints({
  arkDiscovery,
  signal,
}: SetupCheckArgs): Promise<SetupCheckResult> {
  if (!arkDiscovery?.present)
    return {
      status: "ok",
      reason: {
        en: "Ark uses /models without optional management keys.",
        zh: "未配置可选管理密钥，方舟使用 /models 列出模型。",
      },
    };
  signal.throwIfAborted();
  const response = await page(arkDiscovery, { PageNumber: 1, PageSize: 1 });
  signal.throwIfAborted();
  if (response.ok)
    return {
      status: "ok",
      reason: { en: "Ark can list inference endpoints.", zh: "方舟可以列出推理接入点。" },
    };
  if (response.reason === "management_access_denied")
    return {
      status: "failing",
      reason: {
        en: "Ark denied ListEndpoints (management_access_denied).",
        zh: "方舟拒绝了 ListEndpoints 请求（management_access_denied）。",
      },
      fix: {
        en: "Check the IAM sub-user's read-only Ark access in the selected region.",
        zh: "请检查 IAM 子用户在所选地域的方舟只读权限。",
      },
    };
  return {
    status: "unknown",
    reason: {
      en: `Could not verify ListEndpoints (${response.reason}).`,
      zh: `无法验证 ListEndpoints 访问权限（${response.reason}）。`,
    },
  };
}
