import { createHash } from "node:crypto";
import type {
  Channel,
  ChannelBroker,
  ExtensionWebSocket,
  SetupCheckDefinition,
  SetupCheckTarget,
} from "@capybara-hq/plugin-sdk";
import {
  createSlackChannel as provider,
  type SlackChannelOptions,
  SlackConnection,
} from "../src/channel.js";
import { escapeSlack, parseSlashCommand, typedCommand } from "../src/commands.js";
import { uploadStatusError } from "../src/errors.js";
import * as checks from "../src/setup-checks.js";
import { verifySlackSignature } from "./signature.js";

type Transport = { apiUrl: string; fetch: (url: string, init?: RequestInit) => Promise<Response> };
const call = (
  o: Transport,
  method: string,
  token: string,
  signal?: AbortSignal,
  body?: Record<string, unknown>,
) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(body ?? {}))
    data.set(k, typeof v === "string" ? v : JSON.stringify(v));
  return o.fetch(new URL(method, o.apiUrl).href, {
    method: "POST",
    redirect: "error",
    headers: { authorization: `Bearer ${token}` },
    ...(body && { body: data }),
    ...(signal && { signal }),
  });
};

// In protocol tests the fake host owns discovery, command references and upload URLs.
// The dual-replica suites use the actual kernel for each of those decisions.
export function createSlackChannel({
  fetch,
  apiUrl,
  ...opts
}: SlackChannelOptions & Transport): Channel {
  const channel = provider(opts);
  const o = { fetch, apiUrl };
  const file = channel.sendFile,
    hook = channel.webhook;
  if (!file || !hook) throw new Error("Expected a full Slack channel");
  function bind<T extends { config: unknown }>(args: T, command?: unknown) {
    const c = SlackConnection.parse(args.config);
    const pending = new Map<string, NonNullable<ReturnType<typeof parseSlashCommand>>>();
    function remember(raw: unknown) {
      const cmd = parseSlashCommand(raw);
      if (cmd) pending.set(cmd.triggerId, cmd);
    }
    if (command) remember(command);
    let uploadUrl: string | undefined;
    const broker: ChannelBroker = {
      configVersion: createHash("sha256").update(c.botToken).digest("hex"),
      credentialPresent: {
        botToken: true,
        appToken: !!c.appToken,
        signingSecret: !!c.signingSecret,
      },
      async request(api, body, signal) {
        if (api.platform !== "slack" || body instanceof FormData)
          throw new Error("Unexpected Slack request");
        if (body?.trigger_id) {
          const id = String(body.trigger_id);
          const cmd = pending.get(id);
          if (!cmd || Object.keys(body).length !== 1)
            throw new Error("Expected an exact command reference");
          pending.delete(id);
          body =
            api.method === "conversations.open"
              ? { users: cmd.userId }
              : {
                  channel: cmd.channelId,
                  text: `<@${cmd.userId}>: ${escapeSlack(typedCommand(cmd))}`,
                };
        }
        const res = await call(o, api.method, c.botToken, signal, body);
        if (api.method !== "files.getUploadURLExternal" || !res.ok) return res;
        const result = (await res.json()) as Record<string, unknown>;
        if (typeof result.upload_url === "string") {
          uploadUrl = result.upload_url;
          result.upload_url = "upload-reference";
        }
        return Response.json(result);
      },
      async upload(ref, bytes, signal) {
        if (ref !== "upload-reference" || !uploadUrl) throw new Error("Invalid upload reference");
        const target = uploadUrl;
        uploadUrl = undefined;
        const res = await fetch(target, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/octet-stream" },
          body: new Uint8Array(bytes),
          ...(signal && { signal }),
        });
        await res.body?.cancel();
        if (!res.ok) throw uploadStatusError(res.status, res.headers.get("retry-after"));
      },
      async openSocket(signal) {
        const res = await call(o, "apps.connections.open", c.appToken ?? "", signal);
        const info = (await res.json()) as { url?: string; error?: string };
        if (!info.url)
          throw Object.assign(new Error("Discovery failed"), {
            code: "slack_webapi_platform_error",
            data: { error: info.error },
          });
        signal?.throwIfAborted();
        const ws = new WebSocket(info.url);
        const close = () => ws.close();
        const stream = new ReadableStream<string>({
          start(controller) {
            ws.addEventListener("message", (e) => {
              const raw = String(e.data);
              const envelope = JSON.parse(raw);
              if (envelope.type === "slash_commands") remember(envelope.payload);
              controller.enqueue(raw);
            });
            ws.addEventListener("close", () => {
              signal?.removeEventListener("abort", close);
              controller.close();
            });
            signal?.addEventListener("abort", close, { once: true });
          },
        });
        const socket = {
          close,
          send: (value: string) => ws.send(value),
          async drain() {},
          async *[Symbol.asyncIterator]() {
            const reader = stream.getReader();
            try {
              for (;;) {
                const item = await reader.read();
                if (item.done) return;
                yield item.value;
              }
            } finally {
              reader.releaseLock();
            }
          },
        };
        return { platform: "slack", socket: socket as unknown as ExtensionWebSocket };
      },
    };
    return { ...args, config: {}, broker };
  }
  return {
    ...channel,
    verify: (a) => channel.verify(bind(a)),
    connect: (a) => channel.connect(bind(a)),
    send: (a) => channel.send(bind(a)),
    update: (a) => channel.update(bind(a)),
    sendFile: (a) => file(bind(a)),
    webhook: {
      async handle(a) {
        const { signingSecret } = SlackConnection.parse(a.config);
        const r = a.request;
        if (!signingSecret || !verifySlackSignature(r.headers, r.body, signingSecret, r.receivedAt))
          return { kind: "reject", status: 401 };
        let data: Record<string, unknown>;
        try {
          const raw = new TextDecoder().decode(r.body);
          const form = r.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")
            ? Object.fromEntries(new URLSearchParams(raw))
            : undefined;
          data = form ? (form.payload ? JSON.parse(form.payload) : form) : JSON.parse(raw);
          if (!data || typeof data !== "object" || Array.isArray(data))
            return { kind: "reject", status: 400 };
        } catch {
          return { kind: "reject", status: 400 };
        }
        if (data.type === "url_verification") {
          if (typeof data.challenge !== "string") return { kind: "reject", status: 400 };
          return {
            kind: "respond",
            response: {
              status: 200,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ challenge: data.challenge }),
            },
          };
        }
        delete data.response_url;
        return hook.handle({
          ...bind(a, data),
          request: {
            ...r,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify(data)),
          },
        });
      },
    },
  };
}

type Probe = NonNullable<Extract<SetupCheckTarget, { kind: "channel-connection" }>["probe"]>;
type CheckTransport = { apiUrl: () => string; fetch: Transport["fetch"] };
function check(def: SetupCheckDefinition, opts: CheckTransport, app = false): SetupCheckDefinition {
  return {
    ...def,
    async run(args) {
      if (args.target.kind !== "channel-connection") return def.run(args);
      const c = args.target.config as { appToken?: string; botToken?: string };
      const probe: Probe = async (signal) => {
        const res = await call(
          { fetch: opts.fetch, apiUrl: opts.apiUrl() },
          app ? "apps.connections.open" : "auth.test",
          (app ? c.appToken : c.botToken) ?? "",
          signal,
        );
        const b = (await res.json()) as {
          ok?: boolean;
          error?: string;
          team_id?: string;
          bot_id?: string;
          is_enterprise_install?: boolean;
        };
        if (res.status === 429) return { ok: false, error: "ratelimited" };
        if (!res.ok || !b.ok) {
          switch (b.error) {
            case "invalid_auth":
            case "not_authed":
            case "token_revoked":
            case "token_expired":
            case "account_inactive":
            case "missing_scope":
            case "not_allowed_token_type":
            case "ratelimited":
              return { ok: false, error: b.error };
            default:
              return { ok: false, error: "unavailable" };
          }
        }
        return {
          ok: true,
          ...(b.bot_id && { botId: b.bot_id }),
          ...(b.team_id && { teamId: b.team_id }),
          enterpriseInstall: b.is_enterprise_install === true,
          scopes: (res.headers.get("x-oauth-scopes") ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter((s) => /^[a-z._:]{1,64}$/.test(s))
            .slice(0, 128),
        };
      };
      return def.run({
        ...args,
        target: {
          ...args.target,
          config: {},
          credentialPresent: { botToken: !!c.botToken, appToken: !!c.appToken },
          probe,
        },
      });
    },
  };
}
export const botTokenCheck = (opts: CheckTransport) => check(checks.botTokenCheck(), opts);
export const botScopesCheck = (opts: CheckTransport) => check(checks.botScopesCheck(), opts);
export const appTokenCheck = (opts: CheckTransport) => check(checks.appTokenCheck(), opts, true);
