import {
  DEVICE_SERVICE_ID_RE,
  DeviceAccessError,
  type DeviceServiceNetwork,
  type DialInChannel,
  FileSystemGoneError,
  isDeviceRequestNotSent,
  isDialInAnswerTimeoutError,
  type ProjectReachAuthority,
  parseProjectReachAuthority,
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
 * The `capybara-device` bodies (protocol 6, `@capybara-hq/plugin-sdk/device-protocol`) over the
 * kernel's dial-in channel: a request body is `{ op, args }`, a response body the operation's
 * result or its typed failure. The kernel relays both without reading them, and the machine is
 * not trusted: every request is checked before it is sent and every answer is parsed strictly
 * before anything uses it.
 */

/** The text a machine's `policy` refusal reaches the model with. */
export const POLICY_REFUSAL_PREFIX = "Refused by the machine's local policy: ";

/** The text a machine's `error` result reaches the model with. */
export const ON_MACHINE_PREFIX = "On the connected machine: ";

/** Extra time the machine gets beyond a command's own timeout (spawn, output, the trip back). */
export const EXEC_DEADLINE_MARGIN_MS = 5000;

/** How long the machine may take for one operation other than a command. */
export const OP_DEADLINE_MS = 30_000;

/** A success proof, or undefined when the answer is malformed or lacks a proof. */
export type ReachReply = (proof: ProjectReachAuthority | undefined) => void;

interface CallOptions {
  deadlineMs: number;
  signal: AbortSignal;
  reachReply?: ReachReply | undefined;
}

/** One protocol 6 operation on the device's machine, resolving its validated result. */
export type MachineCall = (
  deviceId: string,
  op: DeviceOperation,
  args: Record<string, unknown>,
  opts: CallOptions,
) => Promise<unknown>;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** An answer the machine sent that is not valid protocol 6: never passed on. */
function invalidAnswer(op: string, error: unknown, reachReply?: ReachReply): ToolError {
  reachReply?.(undefined);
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
  try {
    return await dialIn.request(deviceId, body, {
      timeoutMs: opts.deadlineMs,
      signal: opts.signal,
    });
  } catch (error) {
    if (
      opts.reachReply &&
      !isDeviceRequestNotSent(error) &&
      (opts.signal.aborted || isDialInAnswerTimeoutError(error))
    )
      throw new SandboxOperationOutcomeUnknownError(
        "The device operation was interrupted before its result was received.",
        { cause: error },
      );
    throw error;
  }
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
      throw invalidAnswer(op, e, opts.reachReply);
    }
    if (!res.ok) throw failureOf(res.error, op, opts.reachReply);
    let result: unknown;
    try {
      result = parseOperationResult(op, res.result, requestOf(op, body.args));
    } catch (e) {
      throw invalidAnswer(op, e, opts.reachReply);
    }
    opts.reachReply?.(res.projectReach);
    return result;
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
 * of the refusal code ({@link projectRefusalError}), never the machine's message.
 */
export function failureOf(
  error: Extract<DeviceResponseBody, { ok: false }>["error"],
  op: string,
  reachReply?: ReachReply,
): Error {
  const { kind, message } = error;
  if (kind === "project_refused") {
    // the parser requires the code on this kind; without it the answer is not valid protocol 6
    if (error.refusal === undefined)
      return invalidAnswer(op, "a project refusal without a code", reachReply);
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
        `${POLICY_REFUSAL_PREFIX}${message} (ask the machine's owner to allow it, or use another way)`,
      );
    default:
      return new ToolError(`${ON_MACHINE_PREFIX}${message} (check the path or command and retry)`);
  }
}

/** How long the machine may take to start, stop or read a service (a start spawns a process). */
export const SERVICE_OP_DEADLINE_MS = 60_000;

/**
 * The service op bodies sent beside the protocol 6 operations (capybara-device's `service.*` ops):
 * file and request bodies travel as standard base64.
 */
export type ServiceBody =
  | {
      /** `ifRunning`: the name only; the machine starts nothing and needs no files. */
      op: "service.ensure";
      spec: { name: string };
      network: DeviceServiceNetwork;
      projectReach?: ProjectReachAuthority;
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
      projectReach?: ProjectReachAuthority;
      /**
       * A host service (outside the device sandbox, as the machine's user): started only on files
       * the machine's owner allowed, else answered `consent_needed`. Sent without `env` or
       * `projectReach`.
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

/** A machine's typed failure of a service op as the SDK error the kernel knows. */
function serviceFailure(
  error: { kind?: unknown; message?: unknown; key?: unknown },
  op: string,
): Error {
  const message = typeof error.message === "string" ? error.message : "no message";
  switch (error.kind) {
    case "consent_needed": {
      // the kernel words its own refusal from the code; the key is the machine's, shown only when
      // it is a service id
      const key =
        typeof error.key === "string" && DEVICE_SERVICE_ID_RE.test(error.key)
          ? ` ${error.key}`
          : "";
      return new DeviceAccessError(
        "host_consent_missing",
        `The machine's owner has not allowed this host service; allow it on the machine: capybara-device services allow${key}`,
      );
    }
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
  const res = raw as {
    ok?: unknown;
    result?: unknown;
    error?: unknown;
    projectReach?: unknown;
  } | null;
  if (typeof res !== "object" || res === null || typeof res.ok !== "boolean") {
    throw invalidAnswer(body.op, "not a response body", opts.reachReply);
  }
  if (!res.ok) {
    const e = res.error as { kind?: unknown; message?: unknown; key?: unknown } | null;
    if (!e || typeof e.kind !== "string" || typeof e.message !== "string") {
      throw invalidAnswer(body.op, "invalid error body", opts.reachReply);
    }
    throw serviceFailure(e, body.op);
  }
  try {
    const result = parseResult ? parseResult(res.result) : (res.result as T);
    if (opts.reachReply) {
      opts.reachReply(
        res.projectReach === undefined ? undefined : parseProjectReachAuthority(res.projectReach),
      );
    }
    return result;
  } catch (error) {
    opts.reachReply?.(undefined);
    throw error;
  }
}
