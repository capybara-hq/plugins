import type {
  ExtensionNet,
  ExternalIdentity,
  IdentityEvidence,
  IdentitySource,
  IdentitySourceTenant,
} from "@capybara-hq/plugin-sdk";
import { createRemoteJWKSet, customFetch, type JWTPayload, jwtVerify } from "jose";
import { SLACK_ISSUER, SlackPlatform, type SlackPlatformConfig } from "./config.js";

/** Sign in with Slack 申请的 scope（https://docs.slack.dev/authentication/sign-in-with-slack/ ，2026-10-20 查阅）。 */
export const SLACK_OIDC_SCOPES = "openid email profile";

/**
 * The tenant of a Slack sign-in, as the admin console labels and checks trusted tenants: the
 * workspace (team) id `T…` that `source = slack:<team id>` carries (never the Enterprise Grid `E…`).
 */
export const SLACK_TENANT: IdentitySourceTenant = {
  label: { zh: "Slack 工作区 ID", en: "Slack workspace ID" },
  help: {
    zh: "以 T 开头的工作区 ID：在 Slack 里点工作区名称 →「设置」→「关于此工作区」可以看到，也出现在网页版 Slack 的地址里（app.slack.com/client/T…）。",
    en: "The workspace ID starting with T: in Slack, click the workspace name → Settings → About this workspace, or read it from the web app's address (app.slack.com/client/T…).",
  },
  pattern: "^T[A-Z0-9]+$",
  placeholder: "T0123ABCD",
};
/** Slack's authorization page; the reviewed identity policy fixes it for an isolated sign-in. */
export const SLACK_AUTHORIZE_URL = "https://slack.com/openid/connect/authorize";

/** Slack 在 ID token / userInfo 里用的命名空间声明。 */
const TEAM_CLAIM = "https://slack.com/team_id";
const USER_CLAIM = "https://slack.com/user_id";
/** 单次请求（换 token、userInfo、取 JWKS）的超时；内核给的 signal（15 秒）同时生效。 */
const REQUEST_TIMEOUT_MS = 10_000;

type Claims = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const isHttpUrl = (v: string) => /^https?:\/\//i.test(v);

/** 部署配置 → 登录所需字段；没配 client id / secret 时抛错（内核据此显示「登录方式不可用」）。 */
function loginConfig(config: unknown): SlackPlatformConfig & {
  clientId: string;
  clientSecret: string;
} {
  const c = SlackPlatform.parse(config ?? {});
  if (c.clientId === undefined || c.clientSecret === undefined) {
    throw new Error(
      "Sign in with Slack is not configured: set clientId and clientSecret in the slack plugin deployment config",
    );
  }
  return { ...c, clientId: c.clientId, clientSecret: c.clientSecret };
}

/** POST 一个 Slack Web API 方法（表单），返回 `ok: true` 的响应体；失败只带错误码 / HTTP 状态。 */
async function slackPost(
  fetch: ExtensionNet["fetch"],
  apiUrl: string,
  method: string,
  form: Record<string, string>,
  signal: AbortSignal,
  token?: string,
): Promise<Claims> {
  let res: Response;
  try {
    res = await fetch(new URL(method, apiUrl).href, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  } catch {
    throw new Error(`Slack ${method} failed: network error`);
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Error(`Slack ${method} failed: HTTP ${res.status}`);
  }
  const body = (await res.json().catch(() => undefined)) as Claims | undefined;
  if (body?.ok !== true) {
    throw new Error(`Slack ${method} failed: ${str(body?.error) ?? "malformed response"}`);
  }
  return body;
}

/**
 * Sign in with Slack（`identity-source@1`，OpenID Connect；
 * https://docs.slack.dev/authentication/sign-in-with-slack/ ，2026-10-20 查阅）。
 *
 * - 授权：`<openidUrl>openid/connect/authorize`，`response_type=code`、`scope=openid email profile`、
 *   `client_id`、`redirect_uri`、`state`、`nonce`。
 * - **不用 PKCE**：Slack 的 OIDC 文档与 discovery（`/.well-known/openid-configuration`）都没有声明 PKCE；
 *   Slack 的 PKCE（https://docs.slack.dev/authentication/using-pkce ）只针对 `oauth.v2.*`，且启用后应用
 *   不可逆地变成公开客户端。故忽略内核给的 `codeChallenge` / `codeVerifier`；防护靠内核的 state（单次有效、
 *   绑定浏览器 Cookie）、nonce 与 client secret（机密客户端，`client_secret_post`）。
 * - 回调：`openid.connect.token` 用授权码换 access token 与 `id_token`；**校验 ID token**（jose：JWKS
 *   `<openidUrl>openid/connect/keys` 验 RS256 签名、`iss = https://slack.com`、`aud = clientId`，必须有
 *   `exp` / `iat` / `nonce`，时钟容差 60 秒），再核对 `nonce`）；再用 access token 调 `openid.connect.userInfo` 取资料，其用户 / 工作区必须与 ID token 一致。
 * - 身份键：`source = slack:<team_id>`、`externalId` = Slack user id（`https://slack.com/user_id`，即渠道入站的
 *   发言人 id、`users.list` 的 `id`），`tenantId` = team id——与渠道、通讯录同一个键。
 * - `emailVerified` 取 Slack 的 `email_verified`（必须是 true 才算）。
 * 错误消息只带错误码，不带 client secret、授权码或令牌。
 */
type KeySetFn = (openidUrl: string) => ReturnType<typeof createRemoteJWKSet>;

function buildAuthorizeUrl(
  baseUrl: URL,
  clientId: string,
  redirectUri: string,
  state: string,
  nonce: string,
): string {
  baseUrl.searchParams.set("response_type", "code");
  baseUrl.searchParams.set("scope", SLACK_OIDC_SCOPES);
  baseUrl.searchParams.set("client_id", clientId);
  baseUrl.searchParams.set("redirect_uri", redirectUri);
  baseUrl.searchParams.set("state", state);
  baseUrl.searchParams.set("nonce", nonce);
  return baseUrl.toString();
}

async function verifyIdTokenClaims(
  idToken: string,
  keySet: KeySetFn,
  openidUrl: string,
  clientId: string,
  nonce: string,
  signal: AbortSignal,
): Promise<{ teamId: string; userId: string }> {
  let claims: JWTPayload;
  try {
    claims = (
      await jwtVerify(idToken, keySet(openidUrl), {
        issuer: SLACK_ISSUER,
        audience: clientId,
        algorithms: ["RS256"],
        clockTolerance: 60,
        requiredClaims: ["exp", "iat", "nonce"],
      })
    ).payload;
  } catch (e) {
    throw new Error(`Slack ID token rejected: ${(e as Error).message}`);
  }
  signal.throwIfAborted();
  if (claims.nonce !== nonce) throw new Error("Slack ID token rejected: nonce mismatch");
  const teamId = str(claims[TEAM_CLAIM]);
  const userId = str(claims[USER_CLAIM]) ?? str(claims.sub);
  if (!teamId || !userId) throw new Error("Slack ID token rejected: no team / user id");
  return { teamId, userId };
}

function buildSlackIdentity(info: Claims, teamId: string, userId: string): ExternalIdentity {
  const email = str(info.email);
  const picture = str(info.picture);
  return {
    source: `slack:${teamId}`,
    externalId: userId,
    tenantId: teamId,
    ...(email !== undefined && { email }),
    emailVerified: email !== undefined && info.email_verified === true,
    displayName: str(info.name) ?? str(info.given_name) ?? userId,
    ...(picture !== undefined && isHttpUrl(picture) && { avatarUrl: picture }),
  };
}

async function handleSlackCallback(
  fetch: ExtensionNet["fetch"],
  exchangeIdentity: ExtensionNet["exchangeIdentity"] | undefined,
  keySet: KeySetFn,
  args: Parameters<IdentitySource["callback"]>[0],
): Promise<ExternalIdentity | { evidence: IdentityEvidence }> {
  const { config, redirectUri, query, nonce, signal, exchange } = args;
  if (exchange !== undefined) {
    // Isolated: the kernel exchanged the code and verified the ID token (signature, issuer,
    // audience, nonce, the team and user claims); only its evidence goes back.
    if (exchangeIdentity === undefined) throw new Error("Slack sign-in exchange unavailable");
    const { evidence } = await exchangeIdentity(exchange);
    signal.throwIfAborted();
    return { evidence };
  }
  const c = loginConfig(config);
  if (query.error !== undefined) {
    throw new Error(`Slack authorization failed: ${query.error.slice(0, 100)}`);
  }
  const code = query.code;
  if (code === undefined || code === "") throw new Error("Slack authorization code missing");

  const token = await slackPost(
    fetch,
    c.apiUrl,
    "openid.connect.token",
    {
      client_id: c.clientId,
      client_secret: c.clientSecret,
      code,
      redirect_uri: redirectUri,
    },
    signal,
  );
  const accessToken = str(token.access_token);
  const idToken = str(token.id_token);
  if (!accessToken || !idToken) {
    throw new Error("Slack openid.connect.token failed: no access_token / id_token");
  }

  const { teamId, userId } = await verifyIdTokenClaims(
    idToken,
    keySet,
    c.openidUrl,
    c.clientId,
    nonce,
    signal,
  );
  const info = await slackPost(fetch, c.apiUrl, "openid.connect.userInfo", {}, signal, accessToken);
  const infoUser = str(info[USER_CLAIM]) ?? str(info.sub);
  if (infoUser !== userId || str(info[TEAM_CLAIM]) !== teamId) {
    throw new Error("Slack userInfo does not match the ID token (user / team)");
  }
  return buildSlackIdentity(info, teamId, userId);
}

export function createSlackIdentitySource(
  fetch: ExtensionNet["fetch"],
  /**
   * Present only in an isolated revision (`ctx.net.exchangeIdentity`): the kernel then runs the
   * code exchange and the ID token verification under the reviewed identity policy.
   */
  exchangeIdentity?: ExtensionNet["exchangeIdentity"],
): IdentitySource {
  /** One remote JWK set per JWKS URL (jose manages its own cache and cooldown). */
  const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
  const keySet: KeySetFn = (openidUrl) => {
    const url = new URL("openid/connect/keys", openidUrl).toString();
    let set = jwks.get(url);
    if (!set) {
      set = createRemoteJWKSet(new URL(url), {
        timeoutDuration: REQUEST_TIMEOUT_MS,
        [customFetch]: (u, init) => fetch(u, init),
      });
      jwks.set(url, set);
    }
    return set;
  };

  return {
    label: { zh: "Slack", en: "Slack" },
    tenant: SLACK_TENANT,

    authorizeUrl({ config, redirectUri, state, nonce }) {
      if (exchangeIdentity !== undefined) {
        // Isolated: the config is the policy's projection (the client ID only), and the kernel
        // accepts the reviewed authorization page with the required parameters and `scope` only.
        const clientId = SlackPlatform.parse(config ?? {}).clientId;
        if (clientId === undefined) {
          throw new Error(
            "Sign in with Slack is not configured: set clientId and clientSecret in the slack plugin deployment config",
          );
        }
        return buildAuthorizeUrl(new URL(SLACK_AUTHORIZE_URL), clientId, redirectUri, state, nonce);
      }
      const c = loginConfig(config);
      return buildAuthorizeUrl(
        new URL("openid/connect/authorize", c.openidUrl),
        c.clientId,
        redirectUri,
        state,
        nonce,
      );
    },

    callback(args) {
      return handleSlackCallback(fetch, exchangeIdentity, keySet, args);
    },
  };
}
