// What the plugin page and the conversation target share of the device link: one request to the
// `agents` daemon, and the refusals of `ctx.deviceAccess` a retry cannot fix.

import {
  type DeviceAccessCtx,
  DeviceAccessError,
  type DevicePersonScope,
  type PersonalDeviceView,
} from "@capybara-hq/plugin-sdk";
import type { AgentReply, AgentRequest } from "../daemon/protocol.js";
import { SERVICE } from "./service.js";
export const restarting = (d: PersonalDeviceView) => d.restartingHostServices.includes(SERVICE);
export const isRestarting = (e: unknown) =>
  typeof e === "object" &&
  e !== null &&
  "name" in e &&
  e.name === "DeviceAccessError" &&
  "code" in e &&
  e.code === "host_service_restarting";

import type { Blocked } from "./store.js";

/** A stop, a delete or a background probe's acknowledgement. */
export const SHORT_TIMEOUT_MS = 15_000;

/**
 * The longest a conversation target call takes when it only makes requests to a running service
 * (a stop, a delete): below the kernel's call budget (`tools.timeoutMs`, 60 s by default), so the
 * plugin's own call ends (and the kernel's retry starts) before the kernel abandons it.
 */
export const CALL_BUDGET_MS = 45_000;

/**
 * The longest a start of the host service (`ensureHostService`) is given: it waits up to 90 s for
 * the owner's consent dialog on the machine. It fits inside the kernel's 120 s person scope and
 * the kernel's 130 s budget for the target calls that start, send, answer and delete. Target calls
 * that may start the service budget this long; calls that only make requests to a running service
 * keep {@link CALL_BUDGET_MS}.
 */
export const START_BUDGET_MS = 110_000;

/**
 * Waits for `p` at most `ms` (and never past `signal`): its value, or undefined once the wait is
 * over (`p` goes on in the background; its failure must be handled by the caller's chain).
 * `AbortSignal.timeout` does the timing: extensions may not use timers.
 */
export function within<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = AbortSignal.timeout(Math.max(1, ms));
    let settled = false;
    const done = (v: T | undefined) => {
      if (settled) return;
      settled = true;
      timer.removeEventListener("abort", over);
      signal?.removeEventListener("abort", over);
      resolve(v);
    };
    const over = () => done(undefined);
    if (signal?.aborted) return done(undefined);
    timer.addEventListener("abort", over, { once: true });
    signal?.addEventListener("abort", over, { once: true });
    p.then(
      (v) => done(v),
      () => done(undefined),
    );
  });
}

/**
 * `p` within `ms` and `signal`: its value, or a rejection once the time is over (`what … did not
 * finish within N s`, which the kernel retries) or the call was aborted (the signal's reason).
 */
export async function bounded<T>(
  p: Promise<T>,
  ms: number,
  signal: AbortSignal,
  what: string,
): Promise<T> {
  let failure: { e: unknown } | undefined;
  const watched = p.then(
    (v) => ({ v }),
    (e: unknown) => {
      failure = { e };
      return undefined;
    },
  );
  const r = await within(watched, ms, signal);
  if (failure !== undefined) throw failure.e;
  if (r !== undefined) return r.v;
  signal.throwIfAborted();
  throw new Error(`${what} did not finish within ${Math.round(ms / 1000)} s.`);
}

/** A call scope the kernel refused: not issued, revoked, or bound to another device. */
export const isScopeRefusal = (e: unknown): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { name?: unknown }).name === "DeviceAccessError" &&
  (e as { code?: unknown }).code === "invalid_request";

const ENC = new TextEncoder();
const DEC = new TextDecoder();

/**
 * Refusals of `ctx.deviceAccess` a retry cannot fix (by name and code, so a second SDK copy's
 * error matches): the person must act first. Anything else (the machine did not answer) is thrown
 * for the kernel to retry. What each means for the person is this plugin's own copy, by code: the
 * kernel's message is never shown (an isolated kernel sends one fixed text for every refusal, so
 * only the code is a contract).
 */
// capybara:allow-module-state read-only copy of the refusal codes, never written
export const REFUSAL_TEXT: Readonly<Record<string, { readonly zh: string; readonly en: string }>> =
  Object.freeze({
    host_consent_missing: {
      zh: "这台电脑的主人还没有允许可信插件在上面运行程序。",
      en: "The owner of this computer has not allowed trusted plugins to run programs on it.",
    },
    not_personal_device: {
      zh: "这台设备不是你的个人设备。",
      en: "This device is not one of your personal devices.",
    },
    capability_missing: {
      zh: "这台设备或这个组织无法运行本地智能体服务。",
      en: "This device or this organization cannot run the local agents service.",
    },
    no_device: {
      zh: "找不到这台设备。",
      en: "The device was not found.",
    },
    host_not_declared: {
      zh: "这个插件的版本没有声明本地智能体服务。",
      en: "This version of the plugin does not declare the local agents service.",
    },
  });

export function refusalOf(e: unknown): Blocked | null {
  if (typeof e !== "object" || e === null) return null;
  const { name, code, details } = e as { name?: unknown; code?: unknown; details?: unknown };
  const copy = typeof code === "string" ? REFUSAL_TEXT[code] : undefined;
  if (name !== "DeviceAccessError" || typeof code !== "string" || !copy) return null;
  const out: Blocked = { code, message: copy.en };
  if (typeof details === "object" && details !== null) {
    const { reason } = details as { reason?: unknown };
    if (typeof reason === "string") out.reason = reason;
  }
  return out;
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
    if (
      (body.op === "start" || body.op === "send") &&
      "ok" in reply &&
      reply.ok === false &&
      "code" in reply &&
      reply.code === "service_restarting" &&
      "reason" in reply &&
      (reply.reason === "placement_sealed" || reply.reason === "reconciliation_pending") &&
      "error" in reply &&
      typeof reply.error === "string" &&
      Object.keys(reply).every((k) => ["ok", "code", "reason", "error"].includes(k))
    ) {
      throw new DeviceAccessError(
        "host_service_restarting",
        "Restarting the local agent service…",
        { cause: { code: reply.code, reason: reply.reason } },
      );
    }
    return reply as AgentReply;
  };
}
