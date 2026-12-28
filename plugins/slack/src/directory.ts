import type {
  Directory,
  DirectoryMember,
  ExtensionNet,
  SecretReference,
} from "@capybara-hq/plugin-sdk";
import { directoryCredsOf, directoryTeamOf, workspaceTokenProblem } from "./config.js";

/** The id of the reviewed bot token placement (`permissions.credentialPlacements`). */
export const SLACK_DIRECTORY_PLACEMENT = "directory";
/** The bot token's config path, the key of its presence flag in an isolated call. */
const BOT_TOKEN_FIELD = "directory.botToken";

/** The token itself (in process), or a claim of a reviewed reference per request (isolated). */
type SlackAuth = { token: string } | { claim: () => Promise<SecretReference>; orgId?: string };

export interface SlackDirectoryOptions {
  /** Web API 根地址（默认 https://slack.com/api/；测试指向假 Slack）。 */
  apiUrl: string;
  fetch: ExtensionNet["fetch"];
  /** 每页人数（`users.list` 的 `limit`；默认 200，Slack 建议不超过 200）。 */
  pageSize?: number;
  /** 单次请求超时（默认 15 秒）。 */
  requestTimeoutMs?: number;
  /**
   * Present in an isolated revision (`ctx.secrets.configReference`): claims the reviewed bot token
   * placement, so the kernel attaches the token to one request.
   */
  configReference?: ((declaration: string) => Promise<SecretReference>) | undefined;
  /** 429 时最多重试几次（默认 3）。 */
  maxRateLimitRetries?: number;
  /**
   * 每次 `listMembers`（一页）内按 Retry-After 累计等待的预算（默认 30 秒）；下一次等待超出剩余预算就直接
   * 抛错，本轮同步记为不完整。
   */
  maxRateLimitWaitMs?: number;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined;
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

/** 可中止的等待：signal 中止时以其原因拒绝。 */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = AbortSignal.timeout(ms);
    const both = AbortSignal.any([signal, timer]);
    both.addEventListener("abort", () => (signal.aborted ? reject(signal.reason) : resolve()), {
      once: true,
    });
  });

/** Slackbot 的固定 user id：`users.list` 里它的 `is_bot` 为 false，要按 id 排除。 */
const SLACKBOT = "USLACKBOT";

/**
 * Slack 通讯录（`directory@1`）：`users.list` 分页列出工作区成员
 * （https://docs.slack.dev/reference/methods/users.list ，2026-10-20 查阅）。
 *
 * - Config: `directory: { teamId, botToken }` of the org's effective config (overridable)；机器人令牌需 `users:read` 与 `users:read.email`（没有后者拿不到邮箱）。
 *   `configured()`：两项都填了（且 `teamId` 是 `T…`）才算配置好；否则内核静默跳过同步（Ruling A28）。
 * - 每页先 `auth.test`：租户是工作区（Ruling A26）。令牌是组织级安装（`is_enterprise_install`）或 `team_id`
 *   不是 `T…`（企业 id `E…`）都拒绝；`team_id` 还必须等于配置的 `teamId`——成员的 `tenantId`
 *   （身份键 `slack:<teamId>`）不能张冠李戴。`users.list` 也带 `team_id`。
 * - 排除机器人（`is_bot`）、Slackbot（`USLACKBOT`）、访客（`is_restricted` 多频道访客、`is_ultra_restricted`
 *   单频道访客，Ruling A29）以及 Enterprise Grid 下自身 `team_id` 存在且不等于 `teamId` 的其他工作区成员；
 *   `deleted = true` → `active = false`。
 * - `emailVerified` 一律 false：`users.list` 文档没有说明 `profile.email` 是否经过验证（登录时 OIDC 的
 *   `email_verified` 才算数）。内核只对受信任租户合并账号，这里不放宽。
 * - 游标：`response_metadata.next_cursor`（空串表示最后一页）原样作 `next`。
 * - 限流：`users.list` 为 Tier 2（20+ 次/分钟）。HTTP 429 时按 `Retry-After` 在 signal 内等待后重试，最多
 *   `maxRateLimitRetries` 次，且一页内累计等待不超过 `maxRateLimitWaitMs`（默认 30 秒）；超出预算或重试用尽
 *   就抛错（内核把本轮记为不完整，不移除任何人），不会无限循环。
 * 错误消息只带错误码 / HTTP 状态，不带令牌。
 */
interface SlackDirectoryRuntime {
  apiUrl: string;
  fetch: ExtensionNet["fetch"];
  pageSize: number;
  timeout: number;
  maxRetries: number;
  maxWait: number;
  configReference: SlackDirectoryOptions["configReference"];
}

function parseRetryAfterMs(res: Response): number {
  const retryAfter = Number(res.headers.get("retry-after") ?? "1");
  return Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 1000;
}

async function fetchSlackDirectoryMethod(
  rt: SlackDirectoryRuntime,
  method: string,
  auth: SlackAuth,
  form: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  try {
    // A reference covers exactly one request, so every attempt claims its own.
    const secretRef = "claim" in auth ? await auth.claim() : undefined;
    return await rt.fetch(
      new URL(method, rt.apiUrl).href,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...("token" in auth && { authorization: `Bearer ${auth.token}` }),
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(rt.timeout)]),
      },
      ...(secretRef === undefined
        ? []
        : [
            {
              secretRef,
              ...("orgId" in auth && auth.orgId !== undefined && { orgId: auth.orgId }),
            },
          ]),
    );
  } catch (e) {
    signal.throwIfAborted();
    throw new Error(`Slack ${method} failed: network error`, { cause: e });
  }
}

async function callSlackDirectory(
  rt: SlackDirectoryRuntime,
  method: string,
  auth: SlackAuth,
  form: Record<string, string>,
  signal: AbortSignal,
  budget: { leftMs: number },
): Promise<Obj> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const res = await fetchSlackDirectoryMethod(rt, method, auth, form, signal);
    if (res.status === 429) {
      await res.body?.cancel();
      const waitMs = parseRetryAfterMs(res);
      if (attempt >= rt.maxRetries || waitMs > budget.leftMs) {
        throw new Error(
          `Slack ${method} rate limited (retry after ${waitMs / 1000}s); the sync will be retried later`,
        );
      }
      budget.leftMs -= waitMs;
      await pause(waitMs, signal);
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`Slack ${method} failed: HTTP ${res.status}`);
    }
    const body = obj(await res.json().catch(() => undefined));
    if (body?.ok !== true) {
      throw new Error(`Slack ${method} failed: ${str(body?.error) ?? "malformed response"}`);
    }
    return body;
  }
}

/**
 * In process the config holds the bot token. In an isolated revision the kernel projects only its
 * presence flag; the provider claims the reviewed placement for each request instead.
 */
function resolveDirectoryAuth(
  configReference: SlackDirectoryOptions["configReference"],
  config: unknown,
  credentialPresent: Readonly<Record<string, boolean>> | undefined,
  orgId: string | undefined,
): { teamId: string; auth: SlackAuth } | undefined {
  const c = directoryCredsOf(config);
  if (c !== undefined) return { teamId: c.teamId, auth: { token: c.botToken } };
  const teamId = directoryTeamOf(config);
  if (teamId === undefined || configReference === undefined) return undefined;
  if (credentialPresent?.[BOT_TOKEN_FIELD] !== true) return undefined;
  return {
    teamId,
    auth: {
      claim: () => configReference(SLACK_DIRECTORY_PLACEMENT),
      ...(orgId !== undefined && { orgId }),
    },
  };
}

function toDirectoryMember(raw: unknown, teamId: string): DirectoryMember | null {
  const u = obj(raw);
  const id = str(u?.id);
  if (!u || !id || id === SLACKBOT || u.is_bot === true) return null;
  // Exclude guests and members of other workspaces under Enterprise Grid
  if (u.is_restricted === true || u.is_ultra_restricted === true) return null;
  const ownTeam = str(u.team_id);
  if (ownTeam !== undefined && ownTeam !== teamId) return null;
  const profile = obj(u.profile);
  const email = str(profile?.email);
  return {
    externalId: id,
    tenantId: teamId,
    ...(email !== undefined && { email }),
    emailVerified: false,
    displayName:
      str(profile?.display_name) ??
      str(profile?.real_name) ??
      str(u.real_name) ??
      str(u.name) ??
      id,
    active: u.deleted !== true,
  };
}

async function listSlackMembers(
  rt: SlackDirectoryRuntime,
  args: Parameters<Directory["listMembers"]>[0],
): ReturnType<Directory["listMembers"]> {
  const { config, cursor, orgId, credentialPresent, signal } = args;
  const resolved = resolveDirectoryAuth(rt.configReference, config, credentialPresent, orgId);
  if (resolved === undefined) {
    throw new Error(
      "Slack directory is not configured: set directory.teamId and directory.botToken in the extension config",
    );
  }
  const { teamId, auth: credential } = resolved;
  const budget = { leftMs: rt.maxWait };
  const auth = await callSlackDirectory(rt, "auth.test", credential, {}, signal, budget);
  const tokenTeam = str(auth.team_id);
  const problem = workspaceTokenProblem(auth);
  if (problem !== undefined) throw new Error(problem);
  if (tokenTeam !== teamId) {
    throw new Error(
      `Slack bot token belongs to team ${tokenTeam ?? "(unknown)"}, not the configured teamId ${teamId}`,
    );
  }
  const page = await callSlackDirectory(
    rt,
    "users.list",
    credential,
    {
      limit: String(rt.pageSize),
      team_id: teamId,
      ...(cursor !== undefined && { cursor }),
    },
    signal,
    budget,
  );
  if (!Array.isArray(page.members)) {
    throw new Error("Slack users.list failed: no members array");
  }
  const members: DirectoryMember[] = [];
  for (const raw of page.members) {
    const member = toDirectoryMember(raw, teamId);
    if (member !== null) members.push(member);
  }
  const next = str(obj(page.response_metadata)?.next_cursor);
  return { members, ...(next !== undefined && { next }) };
}

export function createSlackDirectory(opts: SlackDirectoryOptions): Directory {
  const rt: SlackDirectoryRuntime = {
    apiUrl: opts.apiUrl,
    fetch: opts.fetch,
    pageSize: opts.pageSize ?? 200,
    timeout: opts.requestTimeoutMs ?? 15_000,
    maxRetries: opts.maxRateLimitRetries ?? 3,
    maxWait: opts.maxRateLimitWaitMs ?? 30_000,
    configReference: opts.configReference,
  };

  return {
    configured(config, credentialPresent) {
      return (
        directoryCredsOf(config) !== undefined ||
        (rt.configReference !== undefined &&
          credentialPresent?.[BOT_TOKEN_FIELD] === true &&
          directoryTeamOf(config) !== undefined)
      );
    },
    listMembers(args) {
      return listSlackMembers(rt, args);
    },
  };
}
