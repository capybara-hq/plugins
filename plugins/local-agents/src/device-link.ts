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
 * for the kernel to retry.
 */
// capybara:allow-module-state read-only list of refusal codes, never written
const REFUSALS: readonly string[] = [
  "host_consent_missing",
  "approval_denied",
  "not_personal_device",
  "capability_missing",
  "no_device",
  "host_not_declared",
];

export function refusalOf(e: unknown): Blocked | null {
  if (typeof e !== "object" || e === null) return null;
  const { name, code, message, details } = e as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    details?: unknown;
  };
  if (name !== "DeviceAccessError" || typeof code !== "string" || !REFUSALS.includes(code))
    return null;
  const out: Blocked = { code, message: typeof message === "string" ? message : code };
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
