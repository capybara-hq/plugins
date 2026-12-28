import {
  type ConnectorOpenArgs,
  type ExtensionNet,
  isNetDeniedError,
  type Logger,
  ToolError,
  type ToolResult,
} from "@capybara-hq/plugin-sdk";
import { SERVER_URL_TEXT, urlAllowed } from "./endpoint.js";
import type { Route, RouteParam } from "./route.js";
import { CREDENTIAL_HEADER, RESERVED_HEADERS } from "./spec.js";

/** 401 刷新重试后仍失败（模型可见，英文）。 */
export const AUTH_FAILED_TEXT = "Authentication failed for this app; ask the user to reconnect it.";

/** 连不上服务（模型可见，英文）。 */
export const UNREACHABLE_TEXT =
  "Could not reach the app's server. Retry later, or ask an administrator to check the app.";

/** The guarded fetch every request goes through (`ctx.net.fetch`). */
export type NetFetch = ExtensionNet["fetch"];

/**
 * The kernel's network rules refused a request (model-visible, English): names the host, never the
 * URL's path, query or headers.
 */
export const netDeniedText = (host: string, reason: string) =>
  `The request to ${host || "the app's server"} was refused by the platform's network rules: ${reason} Ask an administrator to check the app's document URL and baseUrl.`;

/** 服务以 3xx 响应（不跟随，模型可见，英文）。 */
export const redirectText = (status: number) =>
  `The app's server responded with a redirect (HTTP ${status}); redirects are not followed. Ask an administrator to check the app endpoint URL.`;

/** 非 2xx 结果里附带的正文最多字符数。 */
const MAX_ERROR_BODY = 4_000;
/** ToolError（5xx）消息里附带的正文最多字符数。 */
const MAX_UNAVAILABLE_BODY = 500;
/** 写进日志的上游错误正文最多字符数。 */
const MAX_LOGGED_BODY = 1_000;

export interface Limits {
  /** 文档最大字节数。 */
  maxSpecBytes: number;
  /** 响应正文最多读取的字节数（超出截断并注明）。 */
  maxResponseBytes: number;
  /** 取文档的时限（毫秒）；工具调用的时限由内核经 signal 控制。 */
  specTimeoutMs: number;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 读正文，最多 `max` 字节；超出时取消剩余部分并标记截断。 */
async function readCapped(
  res: Response,
  max: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      chunks.push(value.subarray(0, max - size));
      size = max;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  return { bytes, truncated };
}

/** fetch 抛错：连接失败与我们自己的时限 → ToolError（unavailable）；调用方的中止原样抛出。 */
function mapFetchError(e: unknown, outer: AbortSignal): unknown {
  if (outer.aborted) return e;
  // ctx.net refused the target (a private address, plain http, ...): a configuration problem, kind
  // error (the remote was never contacted, so it does not count toward the circuit breaker)
  if (isNetDeniedError(e)) return new ToolError(netDeniedText(e.host, e.message));
  if (e instanceof TypeError && e.message === "fetch failed") {
    return new ToolError(UNREACHABLE_TEXT, { kind: "unavailable" });
  }
  // 其余 TypeError 是请求构造错误（如 GET 带请求体、非法 URL / 头），说明远端无关：kind error，不计入熔断
  if (e instanceof TypeError) {
    return new ToolError(
      "The request could not be sent because it is malformed; check the arguments, or ask an administrator to refresh the app if it keeps failing.",
    );
  }
  if (e instanceof DOMException && e.name === "TimeoutError") {
    return new ToolError(
      "The app's server did not respond in time. Retry later, or ask an administrator to check the app.",
      { kind: "unavailable" },
    );
  }
  return e;
}

async function noRedirect(res: Response): Promise<void> {
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new ToolError(redirectText(res.status));
  }
}

/** 取文档（不带凭据）：不跟随重定向、限时、限大小；非 2xx → ToolError（5xx 为 unavailable）。 */
export async function fetchSpec(
  net: NetFetch,
  orgId: string,
  url: string,
  signal: AbortSignal,
  limits: Limits,
): Promise<string> {
  let res: Response;
  try {
    res = await net(
      url,
      {
        headers: {
          accept: "application/json, application/yaml;q=0.9, text/yaml;q=0.9, */*;q=0.5",
        },
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(limits.specTimeoutMs)]),
      },
      { orgId },
    );
  } catch (e) {
    throw mapFetchError(e, signal);
  }
  await noRedirect(res);
  if (!res.ok) {
    await res.body?.cancel();
    throw new ToolError(
      `Fetching the app's OpenAPI document failed with HTTP ${res.status}. Retry later, or ask an administrator to check the document URL.`,
      { kind: res.status >= 500 ? "unavailable" : "error" },
    );
  }
  const tooLarge = () =>
    new ToolError(
      `The app's OpenAPI document is larger than ${limits.maxSpecBytes} bytes. Ask an administrator to check the document.`,
    );
  const len = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(len) && len > limits.maxSpecBytes) {
    await res.body?.cancel();
    throw tooLarge();
  }
  let body: { bytes: Uint8Array; truncated: boolean };
  try {
    body = await readCapped(res, limits.maxSpecBytes);
  } catch (e) {
    throw mapFetchError(e, signal);
  }
  if (body.truncated) throw tooLarge();
  return new TextDecoder().decode(body.bytes);
}

/**
 * The server address of a call: the endpoint's baseUrl when set, else the route's server (resolved
 * at listTools), checked on every call (the document's server is untrusted): http or https without userinfo here,
 * the address itself by ctx.net when the request is sent.
 */
export function resolveBaseUrl(server: string | null, baseUrl: string | undefined): URL {
  const raw = baseUrl ?? server;
  let u: URL | undefined;
  try {
    u = raw === null ? undefined : new URL(raw);
  } catch {
    u = undefined;
  }
  if (!u) {
    throw new ToolError(
      "The OpenAPI document declares no usable absolute server URL; ask an administrator to set the app's baseUrl.",
    );
  }
  if (u.username !== "" || u.password !== "") {
    throw new ToolError(
      "The API base URL must not contain a user name or password; ask an administrator to set the app's baseUrl without credentials.",
    );
  }
  if (!urlAllowed(u)) {
    throw new ToolError(SERVER_URL_TEXT);
  }
  return u;
}

function scalar(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Path parameter (simple style): comma-joined arrays, `k,v,k,v` objects (`k=v,k=v` when exploded). */
function pathValue(p: RouteParam, v: unknown): string {
  if (p.json) return JSON.stringify(v);
  if (Array.isArray(v)) return v.map(scalar).join(",");
  if (isObj(v)) {
    return Object.entries(v)
      .map(([k, x]) => (p.explode ? `${k}=${scalar(x)}` : `${k},${scalar(x)}`))
      .join(",");
  }
  return scalar(v);
}

function queryArraySeparator(style: string): string {
  if (style === "spaceDelimited") return " ";
  if (style === "pipeDelimited") return "|";
  return ",";
}

function appendQueryArray(q: URLSearchParams, p: RouteParam, v: readonly unknown[]): void {
  if (p.explode) {
    for (const x of v) q.append(p.name, scalar(x));
    return;
  }
  q.append(p.name, v.map(scalar).join(queryArraySeparator(p.style)));
}

function appendQueryObject(q: URLSearchParams, p: RouteParam, v: Record<string, unknown>): void {
  if (p.style === "deepObject") {
    for (const [k, x] of Object.entries(v)) q.append(`${p.name}[${k}]`, scalar(x));
    return;
  }
  if (p.explode) {
    for (const [k, x] of Object.entries(v)) q.append(k, scalar(x));
    return;
  }
  q.append(
    p.name,
    Object.entries(v)
      .flatMap(([k, x]) => [k, scalar(x)])
      .join(","),
  );
}

/** Query parameter: form (default explode), spaceDelimited / pipeDelimited, deepObject. */
function appendQuery(q: URLSearchParams, p: RouteParam, v: unknown): void {
  if (p.json) {
    q.append(p.name, JSON.stringify(v));
    return;
  }
  if (Array.isArray(v)) {
    appendQueryArray(q, p, v);
    return;
  }
  if (isObj(v)) {
    appendQueryObject(q, p, v);
    return;
  }
  q.append(p.name, scalar(v));
}

interface BuiltRequest {
  /** Path and query without auth injection; auth is attached on each send. */
  url: URL;
  headers: Record<string, string>;
  body?: string;
}

function buildEncodedPath(
  op: Route,
  pathParams: readonly RouteParam[],
  pathArgs: Record<string, unknown>,
): string {
  return op.path.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    const p = pathParams.find((x) => x.name === name);
    const v = pathArgs[name];
    if (v === undefined || v === null || !p) {
      throw new ToolError(`Missing path parameter "${name}"; pass it as path.${name} and retry.`);
    }
    const s = pathValue(p, v);
    if (s === "") {
      throw new ToolError(
        `Invalid value for path parameter "${name}"; pass a non-empty value and retry.`,
      );
    }
    return encodeURIComponent(s);
  });
}

function assertNoDotSegments(templatePath: string, encodedPath: string): void {
  // Multiple parameters can combine into `.` / `..` (e.g. `/{a}{b}` with a = b = "."); inspect
  // each segment including percent-decoded forms. Because values are encodeURIComponent-encoded,
  // segment indexes match the template so we can report the contributing parameter names.
  const templateSegs = templatePath.split("/");
  for (const [i, seg] of encodedPath.split("/").entries()) {
    let d = seg;
    for (let round = 0; round < 3; round++) {
      if (d === "." || d === "..") {
        const names = [...(templateSegs[i] ?? "").matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
        throw new ToolError(
          `Path parameter ${names.map((n) => `"${n}"`).join(", ") || "values"} form a "." or ".." path segment; pass values that do not combine into "." or "..".`,
        );
      }
      try {
        d = decodeURIComponent(d);
      } catch {
        break;
      }
    }
  }
}

function formatHeaderValue(p: RouteParam, v: unknown): string {
  if (p.json) return JSON.stringify(v);
  if (Array.isArray(v)) return v.map(scalar).join(",");
  return scalar(v);
}

function buildRequestHeaders(
  headerParams: readonly RouteParam[],
  headerArgs: Record<string, unknown>,
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json, */*;q=0.8" };
  const declared = new Map(headerParams.map((p) => [p.name.toLowerCase(), p]));
  for (const [name, v] of Object.entries(headerArgs)) {
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower) || CREDENTIAL_HEADER.test(lower)) {
      throw new ToolError(
        `Header "${name}" cannot be set through tool arguments (credentials come from the app's auth settings); retry without it.`,
      );
    }
    const p = declared.get(lower);
    if (!p) {
      throw new ToolError(
        `Header "${name}" is not a parameter of this operation; pass only the declared headers.`,
      );
    }
    if (v === undefined) continue;
    const value = formatHeaderValue(p, v);
    // Header values must contain only visible ASCII / Latin-1, spaces, and tabs (rejects CR/LF).
    if (!/^[\t\x20-\x7e\x80-\xff]*$/.test(value)) {
      throw new ToolError(
        `Header "${name}" has characters that are not allowed in HTTP headers (such as line breaks or non-Latin-1 text); pass a plain ASCII value.`,
      );
    }
    headers[p.name] = value;
  }
  return headers;
}

function serializeRequestBody(json: boolean, rawBody: unknown): string {
  if (json) return JSON.stringify(rawBody);
  if (typeof rawBody === "string") return rawBody;
  return JSON.stringify(rawBody);
}

/** Builds a request from tool arguments (without auth); parameter errors throw ToolError. */
export function buildRequest(op: Route, input: unknown, base: URL): BuiltRequest {
  const inp = isObj(input) ? input : {};
  const group = (k: string) => (isObj(inp[k]) ? (inp[k] as Record<string, unknown>) : {});
  const byLoc = (loc: RouteParam["in"]) => op.params.filter((p) => p.in === loc);

  const path = buildEncodedPath(op, byLoc("path"), group("path"));
  assertNoDotSegments(op.path, path);

  const url = new URL(base.href);
  url.hash = "";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  const queryArgs = group("query");
  for (const p of byLoc("query")) {
    const v = queryArgs[p.name];
    if (v !== undefined) appendQuery(url.searchParams, p, v);
  }

  const headers = buildRequestHeaders(byLoc("header"), group("headers"));
  if (!op.body) return { url, headers };
  if (inp.body === undefined) {
    if (op.body.required) {
      throw new ToolError("This operation needs a request body; pass it as body and retry.");
    }
    return { url, headers };
  }
  headers["content-type"] = op.body.mediaType;
  return { url, headers, body: serializeRequestBody(op.body.json, inp.body) };
}

const TEXT_TYPE =
  /^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|yaml|x-yaml|javascript|x-www-form-urlencoded|graphql)$)/;
const JSON_TYPE = /^application\/(?:[\w.+-]*\+)?json$/;

/** 正文 → 文本：JSON 美化、文本原样、二进制给出类型与大小。 */
function renderBody(
  contentType: string,
  bytes: Uint8Array,
  truncated: boolean,
  max: number,
): string {
  if (bytes.byteLength === 0) return "(empty body)";
  const media = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  let text: string | undefined;
  if (media === "") {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = undefined;
    }
  } else if (TEXT_TYPE.test(media)) {
    text = new TextDecoder().decode(bytes);
  }
  if (text === undefined) {
    const size = truncated ? `more than ${max} bytes` : `${bytes.byteLength} bytes`;
    return `[Binary response body (${media || "unknown type"}, ${size}) omitted]`;
  }
  if (JSON_TYPE.test(media) && !truncated) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // 不是合法 JSON：原样
    }
  }
  return truncated ? `${text}\n[Response truncated at ${max} bytes]` : text;
}

/**
 * Sends one call. Before every send, `auth()` gives a fresh one-use credential reference that
 * `ctx.net.fetch` attaches (the plugin never sees the credential); redirects are not followed.
 * 401 -> `onUnauthorized()` and one retry, still 401 throws the authentication failure; 5xx -> a
 * ToolError (`unavailable`, the body truncated into a log line); any other non-2xx -> an `isError`
 * result (status and body).
 */
export async function send(
  net: NetFetch,
  req: BuiltRequest,
  method: string,
  args: ConnectorOpenArgs,
  signal: AbortSignal,
  limits: Limits,
  log: Logger,
): Promise<ToolResult> {
  const combined = AbortSignal.any([signal, args.signal]);
  const once = async (): Promise<Response> => {
    const { secretRef } = await args.auth();
    try {
      return await net(
        req.url.href,
        {
          method: method.toUpperCase(),
          headers: new Headers(req.headers),
          ...(req.body !== undefined && { body: req.body }),
          redirect: "manual",
          signal: combined,
        },
        {
          orgId: args.orgId,
          ...(secretRef !== undefined && { secretRef }),
        },
      );
    } catch (e) {
      throw mapFetchError(e, combined);
    }
  };
  let res = await once();
  await noRedirect(res);
  if (res.status === 401) {
    await res.body?.cancel();
    await args.onUnauthorized();
    res = await once();
    await noRedirect(res);
    if (res.status === 401) {
      await res.body?.cancel();
      throw new ToolError(AUTH_FAILED_TEXT);
    }
  }
  let body: { bytes: Uint8Array; truncated: boolean };
  try {
    body = await readCapped(res, limits.maxResponseBytes);
  } catch (e) {
    throw mapFetchError(e, combined);
  }
  const contentType = res.headers.get("content-type") ?? "";
  const rendered = renderBody(contentType, body.bytes, body.truncated, limits.maxResponseBytes);
  if (res.status >= 500) {
    log.warn("OpenAPI request failed", {
      status: res.status,
      body: rendered.slice(0, MAX_LOGGED_BODY),
    });
    const snippet = rendered.slice(0, MAX_UNAVAILABLE_BODY);
    throw new ToolError(
      `The app's server responded with HTTP ${res.status}: ${snippet}. Retry later, or ask an administrator to check the app.`,
      { kind: "unavailable" },
    );
  }
  const head = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}\ncontent-type: ${contentType || "(none)"}`;
  if (!res.ok) {
    const shown =
      rendered.length > MAX_ERROR_BODY
        ? `${rendered.slice(0, MAX_ERROR_BODY)}\n[Error body truncated]`
        : rendered;
    return { content: [{ type: "text", text: `${head}\n\n${shown}` }], isError: true };
  }
  return { content: [{ type: "text", text: `${head}\n\n${rendered}` }] };
}
