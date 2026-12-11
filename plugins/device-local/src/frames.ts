import {
  DEVICE_SERVICE_ID_RE,
  DeviceAccessError,
  type DeviceServiceNetwork,
  type DialInChannel,
  FileSystemGoneError,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
  SandboxPermissionUnsupportedError,
  SandboxScopeDeniedError,
  SandboxScopeValidationError,
  SandboxWorkUnsettledError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import {
  type BackgroundReadOutputRequest,
  type BindInstanceRequest,
  type DeviceOperation,
  type DeviceRequestBody,
  type DeviceResponseBody,
  parseDeviceFrame,
  parseOperationResult,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { projectRefusalError } from "./project-refusal.js";

/**
 * The `capybara-device` bodies (protocol 7, `@capybara-hq/plugin-sdk/device-protocol`) over the
 * kernel's dial-in channel: a request body is `{ op, args }`, a response body the operation's
 * result or its typed failure. The kernel relays both without reading them, and the machine is
 * not trusted: every request is checked before it is sent and every answer is parsed strictly
 * before anything uses it.
 */

/** The most UTF-16 units of a machine's own message an error passes on. */
export const MACHINE_MESSAGE_MAX_CHARS = 2048;

/**
 * A machine's message cut to {@link MACHINE_MESSAGE_MAX_CHARS}, marked when cut; a cut never
 * splits a surrogate pair (the high half before the cut goes too).
 */
export function capped(message: string): string {
  if (message.length <= MACHINE_MESSAGE_MAX_CHARS) return message;
  let end = MACHINE_MESSAGE_MAX_CHARS;
  const last = message.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${message.slice(0, end)}… (cut)`;
}

/** The text a machine's `policy` refusal (its fixed rules) reaches the model with. */
export const POLICY_REFUSAL_PREFIX = "Refused by the computer's fixed rules: ";

/** The text a machine's `error` result reaches the model with. */
export const ON_MACHINE_PREFIX = "On the connected machine: ";

/** Extra time the machine gets beyond a command's own timeout (spawn, output, the trip back). */
export const EXEC_DEADLINE_MARGIN_MS = 5000;

/** How long the machine may take for one operation other than a command. */
export const OP_DEADLINE_MS = 30_000;

interface CallOptions {
  deadlineMs: number;
  signal: AbortSignal;
}

/** One protocol 7 operation on the device's machine, resolving its validated result. */
export type MachineCall = (
  deviceId: string,
  op: DeviceOperation,
  args: Record<string, unknown>,
  opts: CallOptions,
) => Promise<unknown>;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** An answer the machine sent that is not valid protocol 7: never passed on. */
function invalidAnswer(op: string, error: unknown): ToolError {
  return new ToolError(
    `The connected machine sent an invalid answer to ${op} (${errMsg(error)}); update capybara-device on that machine and retry`,
  );
}

async function relayRequest(
  dialIn: Pick<DialInChannel, "request">,
  deviceId: string,
  body: unknown,
  opts: CallOptions,
): Promise<unknown> {
  opts.signal.throwIfAborted();
  return await dialIn.request(deviceId, body, {
    timeoutMs: opts.deadlineMs,
    signal: opts.signal,
  });
}

/**
 * Runs one operation on the device's machine through `ctx.dialIn` and returns its validated
 * result. The request body is checked first (an invalid one is never sent). The channel's own
 * errors reach the caller unchanged, so the kernel keeps their meaning: `DeviceOfflineError` (no
 * machine within the reconnect grace), `DeviceRequestNotSentError` (the request never left), a
 * restarted program (outcome unknown), a frame too large, an abort. The machine's typed failures
 * map to the SDK's errors ({@link failureOf}); an answer that does not parse is a `ToolError`
 * naming the machine.
 */
export function machineCall(dialIn: Pick<DialInChannel, "request">): MachineCall {
  return async (deviceId, op, args, opts) => {
    const body: DeviceRequestBody = parseDeviceFrame({ op, args }, "req");
    const raw = await relayRequest(dialIn, deviceId, body, opts);
    let res: DeviceResponseBody;
    try {
      res = parseDeviceFrame(raw, "res");
    } catch (e) {
      throw invalidAnswer(op, e);
    }
    if (!res.ok) throw failureOf(res.error, op);
    try {
      return parseOperationResult(op, res.result, requestOf(op, body.args));
    } catch (e) {
      throw invalidAnswer(op, e);
    }
  };
}

/** The original request when result validation checks bounds or an exact identity. */
function requestOf(
  op: DeviceOperation,
  args: Readonly<Record<string, unknown>>,
): BackgroundReadOutputRequest | BindInstanceRequest | undefined {
  if (op === "backgroundReadOutput") return args as unknown as BackgroundReadOutputRequest;
  if (op === "bindInstance") return args as unknown as BindInstanceRequest;
  return undefined;
}

/**
 * A machine's typed failure as the SDK error the kernel knows. A `project_refused` outcome is the
 * provider refusing a project directory (`ProjectPathRefusedError`): its reason is the fixed text
 * of the refusal code ({@link projectRefusalError}), never the machine's message. A code the
 * protocol does not know (the protocol 6 `outside-reach`) fails parsing: an invalid answer.
 */
export function failureOf(
  error: Extract<DeviceResponseBody, { ok: false }>["error"],
  op: string,
): Error {
  const { kind } = error;
  const message = capped(error.message);
  if (kind === "project_refused") {
    // the parser requires a known code on this kind; without it the answer is not protocol 7
    if (error.refusal === undefined) return invalidAnswer(op, "a project refusal without a code");
    return projectRefusalError(error.refusal);
  }
  switch (kind) {
    case "denied":
      return new SandboxScopeDeniedError(message);
    case "unsupported":
      return new SandboxPermissionUnsupportedError(message);
    case "unsettled":
      return new SandboxWorkUnsettledError(message);
    case "unknown":
      return new SandboxOperationOutcomeUnknownError(message);
    case "invalid":
      return new SandboxScopeValidationError(message);
    case "gone":
      return new SandboxGoneError(message);
    case "fs_gone":
      return new FileSystemGoneError(message);
    case "policy":
      return new ToolError(
        `${POLICY_REFUSAL_PREFIX}${message} (the computer never allows this; use another way)`,
      );
    default:
      return new ToolError(`${ON_MACHINE_PREFIX}${message} (check the path or command and retry)`);
  }
}

/** How long the machine may take to start, stop or read a service (a start spawns a process). */
export const SERVICE_OP_DEADLINE_MS = 60_000;

/**
 * How long the machine may take for a host service start (`service.ensure` with `host: true`):
 * it may wait up to 90 s for its owner's answer in the consent dialog before it starts the program
 * or answers `consent_needed`.
 */
export const HOST_SERVICE_ENSURE_DEADLINE_MS = 100_000;

/**
 * The service op bodies sent beside the protocol 7 operations (capybara-device's `service.*` ops):
 * file and request bodies travel as standard base64.
 */
export type ServiceBody =
  | {
      /** `ifRunning`: the name only; the machine starts nothing and needs no files. */
      op: "service.ensure";
      spec: { name: string };
      network: DeviceServiceNetwork;
      ifRunning: true;
    }
  | {
      op: "service.ensure";
      spec: {
        name: string;
        entry: string;
        args: string[];
        files?: Record<string, string>;
        env?: Record<string, string>;
      };
      /** `sha256:` + hex over the files ({@link deviceServiceFilesDigest}); sent with or without `files`. */
      filesDigest?: string;
      network: DeviceServiceNetwork;
      /**
       * A host service (outside the device sandbox, as the machine's user): started only on files
       * the machine's owner allowed, else answered `consent_needed`. Sent without `env`.
       */
      host?: true;
    }
  | { op: "service.stop"; name: string }
  | { op: "service.status"; name: string }
  | { op: "service.request"; name: string; body: string; timeoutMs: number }
  /** The kernel stored the host service event `seq` (`ctx.devices.serviceEvent`): the machine drops it. */
  | { op: "service.event.ack"; name: string; seq: number };

/** A machine's `invalid` or `files_needed` answer to a service op, with its kind. */
export class ServiceOpRefusedError extends ToolError {
  constructor(
    message: string,
    readonly refusal: "invalid" | "files_needed",
  ) {
    super(message);
  }
}

/** How a capybara-device from before service ids refuses one ("Invalid device service name"). */
export const OLD_SERVICE_NAME_REFUSAL = /Invalid device service name\b/;

/** A queued prompt id as capybara-device names one. */
const PROMPT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Why the machine refused a host start for consent (`consent_needed`'s `reason`). */
export type HostConsentReason =
  | "never"
  | "not-now"
  | "timeout"
  | "declined"
  | "changed"
  | "revoked"
  | "full"
  | "rate_limited";

/** The machine's facts of a `host_consent_missing` refusal, from which the kernel words its text. */
export interface HostConsentDetails {
  reason: HostConsentReason;
  /** The prompt a computer without a display queued (`capybara-device prompts allow <id>`). */
  prompt?: string;
}

/** The provider's own wording of each reason, for the error message. */
const CONSENT_REASON_TEXT: Readonly<Record<HostConsentReason, (service: string) => string>> =
  Object.freeze({
    never: () =>
      "The owner of this computer has not allowed trusted plugins to run programs on it; ask them to run capybara-device services enable on the computer, then retry",
    full: (service) =>
      `The owner of this computer already allows as many host services as it can, so ${service} cannot start; ask them to remove one with capybara-device services revoke on the computer, then retry`,
    "not-now": (service) =>
      `The owner of this computer answered Not now when asked to allow ${service}; retry when they want to allow it`,
    timeout: (service) =>
      `Waiting for the owner to allow ${service} on the computer: nobody answered the dialog there in time; retry when the owner is at the computer`,
    declined: (service) =>
      `The owner of this computer declined ${service} or did not answer a moment ago; retry in a few minutes`,
    changed: (service) =>
      `The owner of this computer allowed other files of ${service}; retry so the computer asks about these files`,
    revoked: (service) =>
      `The owner of this computer revoked ${service} or turned host services off; retry so the computer asks again`,
    rate_limited: (service) =>
      `The computer asked its owner about host services too often, so it did not ask about ${service} now; retry in a few minutes`,
  });

const isConsentReason = (v: unknown): v is HostConsentReason =>
  typeof v === "string" && Object.hasOwn(CONSENT_REASON_TEXT, v);

/**
 * The machine's `consent_needed` refusal of a host start: `host_consent_missing`, with the
 * machine's facts in `details` (its reason, and the prompt a computer without a display queued).
 * Its name stays `DeviceAccessError`, so the kernel knows it by name and code.
 */
export class HostConsentMissingError extends DeviceAccessError {
  // TODO: pass `details` through the SDK's DeviceAccessError constructor opts once
  // @capybara-hq/plugin-sdk publishes them (core#1556 Task 12), and drop this property.
  readonly details: HostConsentDetails;

  constructor(message: string, details: HostConsentDetails) {
    super("host_consent_missing", message);
    this.details = details;
  }
}

/**
 * The `host_consent_missing` refusal of a `consent_needed` answer (`{ key, digest, reason,
 * prompt? }`), or an invalid answer when `reason` is not one of the machine's eight reasons or
 * `prompt` is present and not a plain prompt id. The message names what the owner does on the
 * computer: the queued prompt to allow (`capybara-device prompts allow <id>`), `services enable`
 * after "never", `services revoke` when the computer is full. A key only shows as a service id.
 */
function consentFailure(
  error: { key?: unknown; reason?: unknown; prompt?: unknown },
  op: string,
): Error {
  const { reason, prompt } = error;
  if (!isConsentReason(reason))
    return invalidAnswer(op, "a consent refusal without a known reason");
  if (prompt !== undefined && (typeof prompt !== "string" || !PROMPT_ID.test(prompt)))
    return invalidAnswer(op, "a consent refusal whose prompt is no prompt id");
  const service =
    typeof error.key === "string" && DEVICE_SERVICE_ID_RE.test(error.key)
      ? error.key
      : "this host service";
  const details: HostConsentDetails = { reason, ...(prompt !== undefined && { prompt }) };
  // a queued prompt is what the owner answers, unless the computer refuses without asking
  if (prompt !== undefined && reason !== "never" && reason !== "full")
    return new HostConsentMissingError(
      `Waiting for the owner to allow ${service} on the computer, which shows no dialog: run capybara-device prompts allow ${prompt} on the computer, then retry`,
      details,
    );
  return new HostConsentMissingError(CONSENT_REASON_TEXT[reason](service), details);
}

/** A machine's typed failure of a service op as the SDK error the kernel knows. */
function serviceFailure(
  error: { kind?: unknown; message?: unknown; key?: unknown; reason?: unknown; prompt?: unknown },
  op: string,
): Error {
  const message = typeof error.message === "string" ? capped(error.message) : "no message";
  switch (error.kind) {
    case "consent_needed":
      return consentFailure(error, op);
    case "unsupported":
      return new SandboxPermissionUnsupportedError(
        `${message} (update capybara-device on that machine to use device services)`,
      );
    case "denied":
      return new SandboxScopeDeniedError(message);
    case "files_needed":
      return new ServiceOpRefusedError(
        `The connected machine needs the service files for ${op} (retry with the files)`,
        "files_needed",
      );
    case "invalid":
      // a machine from before service ids (core#817) refuses `<extension>.<name>` by the old
      // name rule: only an update helps, never a retry
      if (OLD_SERVICE_NAME_REFUSAL.test(message))
        return new SandboxPermissionUnsupportedError(
          "The connected machine runs a capybara-device that predates device service ids; update capybara-device on that machine, then retry",
        );
      return new ServiceOpRefusedError(
        `The connected machine refused the ${op} request: ${message} (check the request and retry)`,
        "invalid",
      );
    default:
      return new ToolError(`${ON_MACHINE_PREFIX}${message} (check the service and retry)`);
  }
}

/**
 * One service op on the device's machine through `ctx.dialIn`, resolving the `result` of its
 * answer. Channel errors (`DeviceOfflineError`, aborts, timeouts) reach the caller unchanged; a
 * typed failure maps by {@link serviceFailure}; an answer that is no `{ ok }` body is a `ToolError`.
 */
export async function serviceCall<T = unknown>(
  dialIn: Pick<DialInChannel, "request">,
  deviceId: string,
  body: ServiceBody,
  opts: CallOptions,
  parseResult?: (result: unknown) => T,
): Promise<T> {
  const raw = await relayRequest(dialIn, deviceId, body, opts);
  const res = raw as { ok?: unknown; result?: unknown; error?: unknown } | null;
  if (typeof res !== "object" || res === null || typeof res.ok !== "boolean") {
    throw invalidAnswer(body.op, "not a response body");
  }
  if (!res.ok) {
    const e = res.error as Parameters<typeof serviceFailure>[0] | null;
    if (!e || typeof e.kind !== "string" || typeof e.message !== "string") {
      throw invalidAnswer(body.op, "invalid error body");
    }
    throw serviceFailure(e, body.op);
  }
  return parseResult ? parseResult(res.result) : (res.result as T);
}
