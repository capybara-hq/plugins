import {
  type Connector,
  type ConnectorOpenArgs,
  type ConnectorSession,
  credentialOrigin,
  type ElicitationRequest,
  type ElicitationResponse,
  type ExtensionNet,
  isNetDeniedError,
  type Logger,
  type PromptInfo,
  type ToolAnnotations,
  type ToolContent,
  ToolError,
  type ToolResult,
  type ToolSpec,
} from "@capybara-hq/plugin-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ElicitRequestSchema,
  ElicitRequestURLParamsSchema,
  ErrorCode,
  McpError,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** 401 刷新重试后仍失败（模型可见，英文）。 */
export const AUTH_FAILED_TEXT = "Authentication failed for this app; ask the user to reconnect it.";

/** 客户端标识（initialize 时发给服务）。 */
const CLIENT_INFO = { name: "capybara", version: "0.1.0" };

/**
 * SDK 单个请求的超时：设得足够长，让内核管线的超时（经 signal 传入）说了算，
 * 而不是 SDK 默认的 60 秒。
 */
const REQUEST_TIMEOUT_MS = 3_600_000;

/** 分页拉清单的最多页数（防止服务返回循环游标）。 */
const MAX_PAGES = 100;

/** 写进日志的上游错误正文最多字符数。 */
const MAX_LOGGED_BODY = 1_000;

/** 端点固定头里不允许出现的凭据头（凭据走连接器的认证设置，加密存储）。 */
// capybara:allow-module-state 只读常量表
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie"]);

/**
 * http or https. Whether the target is reachable is decided by the kernel's `ctx.net` at request
 * time (https to public addresses; plain http and internal addresses only for an endpoint a super
 * admin allowed for the org).
 */
const urlAllowed = (raw: string): boolean => {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return true; // z.url() reports the format error
  }
  return u.protocol === "https:" || u.protocol === "http:";
};

/**
 * The endpoint: an http(s) URL plus non-secret fixed headers. `url` is the credential origin: the
 * kernel attaches the connection's credential only to requests for its origin (the SDK's
 * `credentialOrigin()`).
 */
export function endpointSchema() {
  return z.object({
    url: credentialOrigin(z.url().refine(urlAllowed, { message: "URL must use http or https" })),
    headers: z
      .record(z.string(), z.string())
      .default({})
      .superRefine((h, ctx) => {
        for (const name of Object.keys(h)) {
          if (CREDENTIAL_HEADERS.has(name.toLowerCase())) {
            ctx.addIssue({
              code: "custom",
              path: [name],
              message:
                "Do not put credentials in endpoint headers; configure the app's auth instead",
            });
          }
        }
      }),
  });
}

export type McpEndpoint = z.infer<ReturnType<typeof endpointSchema>>;

/** The guarded fetch the connector sends every request through (`ctx.net.fetch`). */
export type NetFetch = ExtensionNet["fetch"];

/**
 * The kernel's network rules refused a request (model-visible, English): names the host, never the
 * URL's path, query or headers.
 */
export const netDeniedText = (host: string, reason: string) =>
  `The request to ${host || "the app's server"} was refused by the platform's network rules: ${reason} Ask an administrator to check the app endpoint URL.`;

/** 服务以 3xx 响应（不跟随，模型可见，英文）。 */
export const redirectText = (status: number) =>
  `The app's server responded with a redirect (HTTP ${status}); redirects are not followed. Ask an administrator to check the app endpoint URL.`;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Longest display title kept from an MCP tool (`ToolSpec.title`), in code points. */
const TITLE_MAX = 80;

/**
 * An MCP title cleaned for display, the same way the kernel does it (the kernel is the authority
 * and cleans again): format characters (Cf: bidi overrides and isolates, zero-width) removed,
 * control characters (Cc, newlines included) turned into spaces, whitespace runs collapsed, trimmed
 * and cut to 80 code points; undefined when nothing is left.
 */
function displayTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw
    // format characters except ZWNJ / ZWJ (scripts and emoji sequences need them)
    .replace(/(?![\u200C\u200D])\p{Cf}/gu, "")
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const cut = [...clean].slice(0, TITLE_MAX).join("").trimEnd();
  return cut === "" ? undefined : cut;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

/**
 * An MCP tool list item -> ToolSpec: only name / description / inputSchema / annotations, plus the
 * display-only title (the MCP `title`, else `annotations.title`, cleaned by {@link displayTitle}).
 */
function mapTool(raw: Record<string, unknown>, log: Logger): ToolSpec {
  const name = String(raw.name);
  const ann = isObj(raw.annotations) ? raw.annotations : {};
  // The description fallback keeps the raw (trimmed) MCP title, as before.
  const mcpTitle = firstNonEmptyString(raw.title, ann.title);
  const title = displayTitle(raw.title) ?? displayTitle(ann.title);
  let description = typeof raw.description === "string" ? raw.description.trim() : "";
  if (description === "") {
    description = mcpTitle ?? name;
    log.warn("MCP tool has no description; using its title or name", { tool: name });
  }
  const annotations: ToolAnnotations = {};
  for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    if (typeof ann[k] === "boolean") annotations[k] = ann[k];
  }
  const meta = isObj(raw._meta) ? raw._meta : {};
  if (meta["anthropic/requiresUserInteraction"] === true)
    annotations.requiresUserInteraction = true;
  return {
    name,
    description,
    inputSchema: isObj(raw.inputSchema) ? raw.inputSchema : {},
    ...(Object.keys(annotations).length > 0 && { annotations }),
    // Display only: not sent to the model and outside the kernel's definition fingerprint.
    ...(title !== undefined && { title }),
  };
}

const base64Bytes = (b64: string): number => Buffer.byteLength(b64, "base64");

/** 资源内容（text / blob）→ ToolContent；`prefix` 时给文本加上资源 URI 抬头。 */
function mapResourceContents(r: Record<string, unknown>, prefix: boolean): ToolContent {
  const uri = String(r.uri ?? "");
  const mime = typeof r.mimeType === "string" ? r.mimeType : undefined;
  if (typeof r.text === "string") {
    return { type: "text", text: prefix ? `Resource ${uri}:\n${r.text}` : r.text };
  }
  if (typeof r.blob === "string") {
    if (mime?.startsWith("image/")) return { type: "image", mimeType: mime, data: r.blob };
    return {
      type: "text",
      text: `[Binary resource ${uri} (${mime ?? "unknown type"}, ${base64Bytes(r.blob)} bytes) omitted]`,
    };
  }
  return { type: "text", text: `[Empty resource ${uri}]` };
}

/** MCP 内容块 → ToolContent：非文本且内核不认识的类型给出类型说明，不丢弃。 */
function mapContent(c: unknown): ToolContent {
  if (!isObj(c)) return { type: "text", text: "[Malformed content block omitted]" };
  switch (c.type) {
    case "text":
      return { type: "text", text: String(c.text ?? "") };
    case "image":
      return { type: "image", mimeType: String(c.mimeType ?? ""), data: String(c.data ?? "") };
    case "resource_link":
      return {
        type: "resource_link",
        uri: String(c.uri ?? ""),
        ...(typeof c.name === "string" && { name: c.name }),
        ...(typeof c.mimeType === "string" && { mimeType: c.mimeType }),
      };
    case "resource":
      return isObj(c.resource)
        ? mapResourceContents(c.resource, true)
        : { type: "text", text: "[Malformed resource omitted]" };
    case "audio":
      return {
        type: "text",
        text: `[Audio content (${String(c.mimeType ?? "unknown type")}) omitted]`,
      };
    default:
      return { type: "text", text: `[Unsupported content type "${String(c.type)}" omitted]` };
  }
}

function mapCallResult(r: Record<string, unknown>): ToolResult {
  const content = Array.isArray(r.content) ? r.content.map(mapContent) : [];
  if (content.length === 0 && r.structuredContent !== undefined) {
    content.push({ type: "text", text: JSON.stringify(r.structuredContent) });
  }
  return { content, ...(r.isError === true && { isError: true }) };
}

/** 服务要求用户先在浏览器里完成某步（`-32042`），但内核没有提供 onElicit（模型可见，英文）。 */
export const urlRequiredText = (steps: { message: string; url: string }[]) =>
  `The app requires the user to complete a step in their browser before this call: ${steps
    .map((s) => `${s.message} (${s.url})`)
    .join("; ")}. Ask the user to open the link and complete it, then retry the call.`;

/** 用户没有完成服务要求的浏览器步骤（模型可见，英文）。 */
export const urlNotCompletedText = (message: string) =>
  `The user did not complete the step the app required (${message}). Ask the user whether to try again, or try another approach.`;

/** `-32042`（URL elicitation required）错误里的 elicitation；不是该错误或数据畸形 → undefined。 */
function urlElicitations(e: unknown): Extract<ElicitationRequest, { mode: "url" }>[] | undefined {
  if (!(e instanceof McpError) || e.code !== ErrorCode.UrlElicitationRequired) return undefined;
  const raw = (e.data as { elicitations?: unknown } | undefined)?.elicitations;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Extract<ElicitationRequest, { mode: "url" }>[] = [];
  for (const r of raw) {
    const p = ElicitRequestURLParamsSchema.safeParse(r);
    if (!p.success) return undefined;
    out.push({
      mode: "url",
      message: p.data.message,
      url: p.data.url,
      elicitationId: p.data.elicitationId,
    });
  }
  return out;
}

/** 连不上服务（模型可见，英文）。 */
export const UNREACHABLE_TEXT =
  "Could not reach the app's server. Retry later, or ask an administrator to check the app.";

/**
 * 统一错误。`ToolError.kind` 告诉内核是否计入连接器熔断：只有远端不可用（连不上、HTTP 5xx）为 `unavailable`；
 * - 服务端的 JSON-RPC 错误 → ToolError（kind error，带服务的说明；回显的凭据由内核打码）；
 * - HTTP 5xx → ToolError（kind unavailable）、其他非 2xx → ToolError（kind error），都只带状态码（正文已在 fetch 包装里记日志）；
 * - 连接失败（fetch 抛 `TypeError: fetch failed`）→ ToolError（kind unavailable）；
 * - ToolError（认证失败、重定向）原样（kind error）；
 * - 本地产生的超时 / 连接关闭 / 中止等原样抛出（内核按错误类名处理，计入熔断）。
 */
function mapError(e: unknown): unknown {
  if (e instanceof ToolError) return e;
  if (e instanceof McpError) {
    if (e.code === ErrorCode.RequestTimeout || e.code === ErrorCode.ConnectionClosed) return e;
    // SDK 在服务端与客户端各加一次 "MCP error <code>: " 前缀，去掉后只留服务的说明
    const msg = e.message.replace(/^(MCP error -?\d+: )+/, "");
    return new ToolError(
      `The app returned an error: ${msg} (check the arguments and retry, or ask the user if it keeps failing).`,
    );
  }
  if (e instanceof StreamableHTTPError && typeof e.code === "number" && e.code >= 400) {
    return new ToolError(
      `The app's server responded with HTTP ${e.code}. Retry later, or ask an administrator to check the app.`,
      { kind: e.code >= 500 ? "unavailable" : "error" },
    );
  }
  if (e instanceof TypeError && e.message === "fetch failed") {
    return new ToolError(UNREACHABLE_TEXT, { kind: "unavailable" });
  }
  return e;
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    throw mapError(e);
  }
}

async function sendOnce(
  net: NetFetch,
  endpoint: McpEndpoint,
  args: ConnectorOpenArgs,
  input: string | URL,
  init?: RequestInit,
): Promise<Response> {
  // a one-use reference: ctx.net attaches the credential itself, the plugin never sees it
  const { secretRef } = await args.auth();
  const url = new URL(input);
  const headers = new Headers(init?.headers);
  for (const [k, v] of Object.entries(endpoint.headers)) if (!headers.has(k)) headers.set(k, v);
  const signal = init?.signal ? AbortSignal.any([init.signal, args.signal]) : args.signal;
  // Never follow redirects: that would carry the body and the injected credential headers to
  // another origin. Every request goes through ctx.net with the session's org.
  try {
    return await net(
      url.toString(),
      { ...init, headers, signal, redirect: "manual" },
      {
        orgId: args.orgId,
        ...(secretRef !== undefined && { secretRef }),
      },
    );
  } catch (e) {
    if (isNetDeniedError(e)) throw new ToolError(netDeniedText(e.host, e.message));
    throw e;
  }
}

async function assertNoRedirect(r: Response): Promise<void> {
  if (r.status >= 300 && r.status < 400) {
    await r.body?.cancel();
    throw new ToolError(redirectText(r.status));
  }
}

/**
 * Before every HTTP request, calls `auth()` for a fresh one-use credential reference and passes it
 * to `ctx.net.fetch`, which attaches the credential (the plugin never sees it); the endpoint's fixed
 * headers are added after the protocol's (never overriding them). A 401 calls `onUnauthorized()`
 * and retries once with a new reference; still 401 throws a ToolError. The body of any other
 * non-2xx POST is logged (truncated) as a warning: the kernel logger redacts registered credentials.
 */
function authedFetch(net: NetFetch, endpoint: McpEndpoint, args: ConnectorOpenArgs, log: Logger) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    let res = await sendOnce(net, endpoint, args, input, init);
    await assertNoRedirect(res);
    // GET is an optional standalone SSE stream; the SDK ignores its failure, so skip auth refresh.
    if (res.status === 401 && method !== "GET") {
      await res.body?.cancel();
      await args.onUnauthorized();
      res = await sendOnce(net, endpoint, args, input, init);
      await assertNoRedirect(res);
      if (res.status === 401) {
        await res.body?.cancel();
        throw new ToolError(AUTH_FAILED_TEXT);
      }
    }
    if (!res.ok && method === "POST") {
      const body = await res
        .clone()
        .text()
        .catch(() => "");
      log.warn("MCP request failed", { status: res.status, body: body.slice(0, MAX_LOGGED_BODY) });
    }
    return res;
  };
}

type RequestOpts = (signal?: AbortSignal) => { signal: AbortSignal; timeout: number };

function configureClientHandlers(client: Client, args: ConnectorOpenArgs, log: Logger): void {
  const onElicit = args.onElicit;
  if (onElicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      const p = req.params;
      const request: ElicitationRequest =
        p.mode === "url"
          ? { mode: "url", message: p.message, url: p.url, elicitationId: p.elicitationId }
          : {
              mode: "form",
              message: p.message,
              requestedSchema: p.requestedSchema as Record<string, unknown>,
            };
      const r: ElicitationResponse = await onElicit(request);
      return r.action === "accept"
        ? { action: "accept", ...(r.content !== undefined && { content: r.content }) }
        : { action: r.action };
    });
  }
  // Notify the kernel when the server reports a tool list change (schedules drift check); log errors only.
  const onToolsChanged = args.onToolsChanged;
  if (onToolsChanged) {
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      try {
        // a newer kernel's callback is async (a broker call): its failure is only logged too
        await onToolsChanged();
      } catch (err) {
        log.warn("MCP tools/list_changed callback failed", { err });
      }
    });
  }
}

async function listAllTools(client: Client, opts: RequestOpts, log: Logger): Promise<ToolSpec[]> {
  const out: ToolSpec[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await client.listTools(cursor === undefined ? {} : { cursor }, opts());
    for (const t of r.tools) out.push(mapTool(t as Record<string, unknown>, log));
    cursor = r.nextCursor;
    if (!cursor) break;
  }
  return out;
}

async function callToolWithElicitation(
  client: Client,
  args: ConnectorOpenArgs,
  opts: RequestOpts,
  name: string,
  input: unknown,
  signal: AbortSignal,
): Promise<ToolResult> {
  const call = async () =>
    mapCallResult(
      (await client.callTool(
        { name, arguments: isObj(input) ? input : {} },
        undefined,
        opts(AbortSignal.any([signal, args.signal])),
      )) as Record<string, unknown>,
    );
  try {
    return await call();
  } catch (e) {
    // URL-mode elicitation can also arrive as error -32042: forward each step to the kernel, then retry once.
    const steps = urlElicitations(e);
    if (!steps) throw e;
    if (!args.onElicit) throw new ToolError(urlRequiredText(steps));
    for (const step of steps) {
      const r = await args.onElicit(step);
      if (r.action !== "accept") throw new ToolError(urlNotCompletedText(step.message));
    }
    return call();
  }
}

function attachResourceMethods(session: ConnectorSession, client: Client, opts: RequestOpts): void {
  session.listResources = () =>
    guarded(async () => {
      const out: Awaited<ReturnType<NonNullable<ConnectorSession["listResources"]>>> = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await client.listResources(cursor === undefined ? {} : { cursor }, opts());
        for (const x of r.resources) {
          out.push({
            uri: x.uri,
            name: x.name,
            ...(typeof x.description === "string" && { description: x.description }),
            ...(typeof x.mimeType === "string" && { mimeType: x.mimeType }),
            ...(typeof x.size === "number" && { size: x.size }),
          });
        }
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      return out;
    });
  session.readResource = (uri) =>
    guarded(async () => {
      const r = await client.readResource({ uri }, opts());
      const prefix = r.contents.length > 1;
      return {
        content: r.contents.map((c) => mapResourceContents(c as Record<string, unknown>, prefix)),
      };
    });
}

function attachPromptMethods(session: ConnectorSession, client: Client, opts: RequestOpts): void {
  session.listPrompts = () =>
    guarded(async () => {
      const out: PromptInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await client.listPrompts(cursor === undefined ? {} : { cursor }, opts());
        for (const p of r.prompts) {
          out.push({
            name: p.name,
            ...(typeof p.title === "string" && { title: p.title }),
            ...(typeof p.description === "string" && { description: p.description }),
            arguments: (p.arguments ?? []).map((a) => ({
              name: a.name,
              ...(typeof a.description === "string" && { description: a.description }),
              ...(typeof a.required === "boolean" && { required: a.required }),
            })),
          });
        }
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      return out;
    });
  session.getPrompt = (name, promptArgs) =>
    guarded(async () => {
      const r = await client.getPrompt({ name, arguments: promptArgs }, opts());
      return {
        ...(typeof r.description === "string" && { description: r.description }),
        messages: r.messages.map((m) => ({
          role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
          content: [mapContent(m.content)],
        })),
      };
    });
}

/**
 * Opens an MCP session (Streamable HTTP) scoped to a single operation without in-process caching.
 * Exposes listResources / readResource and listPrompts / getPrompt only when advertised by the server.
 */
async function openSession(
  net: NetFetch,
  endpoint: McpEndpoint,
  args: ConnectorOpenArgs,
  log: Logger,
): Promise<ConnectorSession> {
  // The SDK uses the same fetch for JSON-RPC and its optional SSE GET stream.
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
    fetch: authedFetch(net, endpoint, args, log),
  });
  // Advertise elicitation capabilities (form and url) only when the kernel provides onElicit.
  const client = new Client(CLIENT_INFO, {
    capabilities: args.onElicit ? { elicitation: { form: {}, url: {} } } : {},
  });
  client.onerror = () => {};
  configureClientHandlers(client, args, log);

  const opts: RequestOpts = (signal: AbortSignal = args.signal) => ({
    signal,
    timeout: REQUEST_TIMEOUT_MS,
  });
  try {
    // Under exactOptionalPropertyTypes the SDK Transport type disagrees on sessionId; cast per SDK docs.
    const t = transport as unknown as Parameters<Client["connect"]>[0];
    await guarded(() => client.connect(t, opts()));
  } catch (e) {
    await client.close().catch(() => {});
    throw e;
  }

  const session: ConnectorSession = {
    listTools: () => guarded(() => listAllTools(client, opts, log)),
    callTool: (name, input, signal) =>
      guarded(() => callToolWithElicitation(client, args, opts, name, input, signal)),
    async close() {
      if (transport.sessionId) await transport.terminateSession().catch(() => {});
      await client.close();
    },
  };

  if (client.getServerCapabilities()?.resources) attachResourceMethods(session, client, opts);
  if (client.getServerCapabilities()?.prompts) attachPromptMethods(session, client, opts);
  return session;
}

/** Creates the MCP connector (`connector@1`, kind = `mcp`). */
export function createMcpConnector(deps: {
  log: Logger;
  /** `ctx.net.fetch` in the extension; unit tests inject their own. */
  fetch: NetFetch;
}): Connector {
  const schema = endpointSchema();
  return {
    kind: "mcp",
    endpointSchema: schema,
    open: (args) => openSession(deps.fetch, schema.parse(args.endpoint), args, deps.log),
  };
}
