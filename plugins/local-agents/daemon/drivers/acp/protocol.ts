// ACP v1 wire helpers, constants, and error classification.

import type { AnswerDecision, ExternalReview } from "@capybara-hq/plugin-sdk";
import type { AcpDescriptor } from "../../agents/types.js";
import { vendorDiagnostic, vendorFailure } from "../../failure.js";
import type { AgentKind } from "../../protocol.js";
import { type Json, obj, str } from "../acp-settings.js";
import { errorText, LaunchError } from "../base.js";
import { type JsonRpcPeer, ProcessExited, RpcError } from "../process.js";

export const CLIENT_INFO = { name: "capybara-local-agents", title: "Capybara", version: "1" };
export const INIT_TIMEOUT_MS = 30_000;
export const REQUEST_TIMEOUT_MS = 60_000;
export const TURN_TIMEOUT_MS = 12 * 60 * 60 * 1000;
export const DELTA_MAX_CHARS = 16 * 1024;

export interface OpenRequest {
  rpcId: number | string;
  peer: JsonRpcPeer;
  /** Frozen tool call snapshot captured before replying. */
  payload: unknown;
  /** Our option id (safe for the event) -> decision and the agent's native option id. */
  options: readonly { id: string; decision: AnswerDecision; wire: string }[];
  review: ExternalReview | undefined;
  integrityHash: string;
}

export type AcpCall = (
  peer: JsonRpcPeer,
  method: string,
  params: Json,
  timeout?: number,
  onResult?: (value: unknown) => void,
) => Promise<Json>;

/** The text of an ACP tool call's `content` list (text blocks and diff paths). */
export function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((raw) => {
      const c = obj(raw);
      if (c?.type === "content") return str(obj(c.content)?.text) ?? "";
      if (c?.type === "diff")
        return `${str(c.path) ?? ""}\n${str(c.newText)?.slice(0, 2000) ?? ""}`;
      return "";
    })
    .filter((t) => t !== "")
    .join("\n");
}

export function activityStatus(s: unknown): "running" | "done" | "failed" {
  if (s === "completed") return "done";
  if (s === "failed") return "failed";
  return "running";
}

export function resumeMethod(
  caps: Json | undefined,
): "session/resume" | "session/load" | undefined {
  if (obj(obj(caps?.sessionCapabilities)?.resume)) return "session/resume";
  if (caps?.loadSession === true) return "session/load";
  return undefined;
}

export type PromptStopOutcome =
  | { kind: "ended"; confirmedAttempt: boolean }
  | { kind: "failed"; error: string | LaunchError };

export function classifyPromptStopReason(
  label: string,
  reason: unknown,
  resumable: boolean,
  cancelling: boolean,
): PromptStopOutcome {
  if (reason === "refusal") {
    return { kind: "failed", error: new LaunchError(`${label} refused this request.`, "policy") };
  }
  if (
    reason === "end_turn" ||
    reason === "max_tokens" ||
    reason === "max_turn_requests" ||
    reason === "cancelled"
  ) {
    return { kind: "ended", confirmedAttempt: reason === "end_turn" && resumable && !cancelling };
  }
  return { kind: "failed", error: "Unexpected ACP stop reason." };
}

function matchDescriptorFailure(
  descriptor: AcpDescriptor<AgentKind>,
  rpc: RpcError | undefined,
  msg: string,
): LaunchError | undefined {
  const { label, errors, loginSteps } = descriptor;
  // Some providers wrap plan restrictions in the same RPC error as a missing login.
  if (errors.subscription?.test(msg)) return new LaunchError(msg, "subscription_required", msg);
  if (
    rpc?.code === -32000 ||
    /auth_required/i.test(msg) ||
    obj(rpc?.data)?.code === "auth_required" ||
    errors.auth?.test(msg)
  ) {
    return new LaunchError(loginSteps, "not_logged_in", msg);
  }
  if (errors.network?.test(msg))
    return new LaunchError(`${label} could not reach its service.`, "network", msg);
  if (errors.quota?.test(msg))
    return new LaunchError(`${label} reports its usage limit is reached.`, "quota", msg);
  if (errors.policy?.test(msg)) return new LaunchError(msg, "policy", msg);
  if (errors.rateLimit?.test(msg)) return new LaunchError(msg, "rate_limit", msg);
  return undefined;
}

export function classifyAcpFailure(
  descriptor: AcpDescriptor<AgentKind>,
  version: string | undefined,
  e: unknown,
  method: string,
): LaunchError {
  if (e instanceof LaunchError) return e;
  const msg = vendorDiagnostic(errorText(e));
  const rpc = e instanceof RpcError ? e : undefined;
  const matched = matchDescriptorFailure(descriptor, rpc, msg);
  if (matched) return matched;
  if (rpc?.code === -32601)
    return new LaunchError(
      `${descriptor.label} ${version ?? ""} does not support ${method}.`,
      "invalid_config",
      msg,
    );
  if (method === "process" || e instanceof ProcessExited)
    return vendorFailure(msg, "process_exited");
  if (method === "session/set_mode") return vendorFailure(msg, "mode_rejected");
  if (method.startsWith("session/set_")) return vendorFailure(msg, "invalid_config");
  if (method === "session/load" || method === "session/resume")
    return vendorFailure(msg, "resume_failed");
  return vendorFailure(msg, method === "session/prompt" ? "other" : "start_failed");
}
