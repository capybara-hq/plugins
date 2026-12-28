import type { Channel, ChannelApiRequest, ChannelBroker } from "@capybara-hq/plugin-sdk";
import { workspaceTokenProblem } from "../config.js";
import { platformErrorCode } from "../errors.js";
import type { SlackRuntime } from "./schema.js";

export type SlackMethod = Extract<ChannelApiRequest, { platform: "slack" }>["method"];

export interface SlackWebClient {
  apiCall(method: SlackMethod, body?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function authority(broker?: ChannelBroker): ChannelBroker {
  if (!broker?.credentialPresent.botToken) throw new Error("Slack requires a brokered bot token");
  return broker;
}

/** Failure description for connection or verification errors (error codes only, no credentials). */
export function describeSlackError(e: unknown, what: string): Error {
  const code = platformErrorCode(e);
  if (code !== undefined) return new Error(`Slack ${what} failed: ${code}`);
  const x = e as { code?: unknown; statusCode?: unknown } | undefined;
  if (x?.code === "slack_webapi_http_error") {
    return new Error(`Slack ${what} failed: HTTP ${String(x.statusCode)}`);
  }
  if (x?.code === "slack_webapi_rate_limited_error") {
    return new Error(`Slack ${what} failed: ratelimited`);
  }
  if (x?.code === "slack_webapi_request_error") {
    return new Error(`Slack ${what} failed: network error`);
  }
  return new Error(`Slack ${what} failed`);
}

async function callSlackApi(
  broker: ChannelBroker,
  signal: AbortSignal,
  timeoutMs: number,
  method: SlackMethod,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await broker.request(
      { platform: "slack", method },
      body,
      AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    );
  } catch {
    throw Object.assign(new Error("Slack request failed"), {
      code: "slack_webapi_request_error",
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const retry = response.headers.get("retry-after");
    throw Object.assign(
      new Error("Slack HTTP error"),
      response.status === 429
        ? {
            code: "slack_webapi_rate_limited_error",
            ...(retry && { retryAfter: Number(retry) }),
          }
        : { code: "slack_webapi_http_error", statusCode: response.status },
    );
  }
  const result = (await response.json()) as Record<string, unknown>;
  if (result.ok !== true) {
    const error =
      typeof result.error === "string" && /^[a-z][a-z0-9_.]{0,63}$/.test(result.error)
        ? result.error
        : "unknown_error";
    throw Object.assign(new Error("Slack rejected request"), {
      code: "slack_webapi_platform_error",
      data: { error },
    });
  }
  return result;
}

export function createSlackWebClient(
  broker: ChannelBroker,
  signal: AbortSignal,
  timeoutMs: number,
): SlackWebClient {
  return {
    apiCall(method, body) {
      return callSlackApi(broker, signal, timeoutMs, method, body);
    },
  };
}

export async function verifySlackBot(
  runtime: SlackRuntime,
  { broker, signal }: Parameters<Channel["verify"]>[0],
): ReturnType<Channel["verify"]> {
  const c = authority(broker);
  let r: { user_id?: string; user?: string; team_id?: string; is_enterprise_install?: boolean };
  try {
    r = (await createSlackWebClient(c, signal, runtime.timeoutMs).apiCall("auth.test")) as typeof r;
  } catch (e) {
    throw describeSlackError(e, "auth.test");
  }
  if (!r.user_id || !r.team_id) throw new Error("Slack auth.test returned no bot user");
  // The tenant is the workspace (Ruling A26): reject org-wide / enterprise tokens (same copy as directory).
  const problem = workspaceTokenProblem(r);
  if (problem !== undefined) throw new Error(problem);
  return { botUserId: r.user_id, botName: r.user ?? r.user_id, tenantId: r.team_id };
}
