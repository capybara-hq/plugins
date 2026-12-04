// What the plugin page and the conversation target share of the device link: one request to the
// `agents` daemon, and the refusals of `ctx.deviceAccess` a retry cannot fix.

import type { DeviceAccessCtx, DevicePersonScope } from "@capybara-hq/plugin-sdk";
import type { AgentReply, AgentRequest } from "../daemon/protocol.js";
import { SERVICE } from "./service.js";
import type { Blocked } from "./store.js";

/** A stop, a delete or a background probe's acknowledgement. */
export const SHORT_TIMEOUT_MS = 15_000;

const ENC = new TextEncoder();
const DEC = new TextDecoder();

/**
 * Refusals of `ctx.deviceAccess` a retry cannot fix (by name and code, so a second SDK copy's
 * error matches): the person must act first. Anything else (the machine did not answer) is thrown
 * for the kernel to retry.
 */
// capybara:allow-module-state read-only list of refusal codes, never written
const REFUSALS: readonly string[] = [
  "host_consent_missing",
  "host_gate_closed",
  "not_personal_device",
  "capability_missing",
  "no_device",
  "host_not_declared",
];

export function refusalOf(e: unknown): Blocked | null {
  if (typeof e !== "object" || e === null) return null;
  const { name, code, message } = e as { name?: unknown; code?: unknown; message?: unknown };
  if (name !== "DeviceAccessError" || typeof code !== "string" || !REFUSALS.includes(code))
    return null;
  return { code, message: typeof message === "string" ? message : code };
}

/**
 * One request to the daemon of `at`'s device: the JSON body out, the reply in (checked to carry
 * `ok`). The page and the target share it.
 */
export function daemonRequest(deviceAccess: Pick<DeviceAccessCtx, "hostRequest">) {
  return async (
    at: DevicePersonScope,
    body: AgentRequest,
    timeoutMs: number,
    ifRunning = false,
  ): Promise<AgentReply> => {
    const raw = await deviceAccess.hostRequest(at, {
      service: SERVICE,
      body: ENC.encode(JSON.stringify(body)),
      timeoutMs,
      ...(ifRunning && { ifRunning: true }),
    });
    let reply: unknown;
    try {
      reply = JSON.parse(DEC.decode(raw));
    } catch {
      throw new Error("The local agents service sent an answer that is not JSON.");
    }
    if (
      typeof reply !== "object" ||
      reply === null ||
      typeof (reply as AgentReply).ok !== "boolean"
    )
      throw new Error("The local agents service sent an answer without ok.");
    return reply as AgentReply;
  };
}
