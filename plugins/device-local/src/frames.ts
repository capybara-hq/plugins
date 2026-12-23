import {
  DeviceAccessError,
  DeviceRequestNotSentError,
  type DeviceServiceUploadChunk,
  type DeviceServiceUploadRef,
  type DialInChannel,
  FileSystemGoneError,
  type HostServiceStop,
  type OperationRules,
  SandboxGoneError,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  SandboxWorkUnsettledError,
  type ServiceAdmission,
  type ServiceNetworkRoute,
  type ServiceNetworkSnapshot,
  type ServicePlacement,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import {
  type DeviceOp,
  type DeviceOpResults,
  type DeviceRequestBody,
  type DeviceResponseBody,
  parseDeviceFrame,
  parseOpResult,
} from "@capybara-hq/plugin-sdk/device-protocol";
import { projectRefusalError } from "./project-refusal.js";

/**
 * The `capybara-device` bodies (protocol 10, `@capybara-hq/plugin-sdk/device-protocol`) over the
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
  expectedConnectionId: string;
  deadlineMs: number;
  signal: AbortSignal;
}

/** One protocol 10 operation on the device's machine, resolving its validated result. */
export type MachineCall = <Op extends DeviceOp>(
  deviceId: string,
  op: Op,
  args: object,
  opts: CallOptions,
) => Promise<DeviceOpResults[Op]>;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** An answer the machine sent that is not valid protocol 10: never passed on. */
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
    expectedConnectionId: opts.expectedConnectionId,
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
      return parseOpResult(op, res.result);
    } catch (e) {
      throw invalidAnswer(op, e);
    }
  };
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
    // the parser requires a known code on this kind; without it the answer is not protocol 10
    if (error.refusal === undefined) return invalidAnswer(op, "a project refusal without a code");
    return projectRefusalError(error.refusal);
  }
  switch (kind) {
    case "denied":
      return new SandboxScopeDeniedError(message);
    case "unsettled":
      return new SandboxWorkUnsettledError(message);
    case "unknown":
    case "invalid":
      return new SandboxOperationOutcomeUnknownError(message);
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
 * The service op bodies sent beside the protocol 10 operations (capybara-device's `service.*` ops):
 * file and request bodies travel as standard base64.
 */
export type ServiceBody =
  | DeviceServiceUploadChunk
  | {
      /** `ifRunning`: the name only; the machine starts nothing and needs no files. */
      op: "service.ensure";
      spec: { name: string };
      rules: OperationRules;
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
      upload?: DeviceServiceUploadRef;
      rules: OperationRules;
      /**
       * A host service (outside the device sandbox, as the machine's user): started only on files
       * the machine's owner allowed, else answered `consent_needed`. Sent without `env`.
       */
      host?: true;
      placement?: ServicePlacement;
    }
  | ({ op: "service.network" } & ServiceNetworkSnapshot)
  | ({ op: "service.stopHost" } & HostServiceStop)
  | { op: "service.stop"; name: string }
  | { op: "service.status"; name: string }
  | {
      op: "service.request";
      route?: ServiceNetworkRoute;
      admission?: ServiceAdmission;
      name: string;
      body: string;
      timeoutMs: number;
    }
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

// A request refusal describes a running service whose files may have changed
// since ensure. Its reported digest is never evidence for placement or a grant.
function matchesConsentRefusal(body: ServiceBody, key: unknown, digest: unknown): boolean {
  if (typeof digest !== "string" || digest.length !== 71 || !/^sha256:[0-9a-f]{64}$/.test(digest))
    return false;
  if (body.op === "service.request")
    return (
      body.route === undefined &&
      key === body.name &&
      (!body.admission || key === body.admission.service)
    );
  return (
    body.op === "service.ensure" &&
    "host" in body &&
    body.host === true &&
    key === body.spec.name &&
    digest === body.filesDigest
  );
}

function serviceFailure(
  error: { kind?: unknown; message?: unknown; key?: unknown; digest?: unknown; reason?: unknown },
  op: string,
): Error {
  const message = typeof error.message === "string" ? capped(error.message) : "no message";
  switch (error.kind) {
    case "consent_needed":
      if (error.reason !== "disabled" && error.reason !== "unreadable")
        return invalidAnswer(op, "invalid consent refusal");
      return new DeviceAccessError(
        "host_consent_missing",
        error.reason === "disabled"
          ? "The owner disabled host services on this computer."
          : "The computer could not read its host service settings.",
        { details: { reason: error.reason } },
      );
    case "denied":
      return new SandboxScopeDeniedError(message);
    case "files_needed":
      return new ServiceOpRefusedError(
        `The connected machine needs the service files for ${op} (retry with the files)`,
        "files_needed",
      );
    case "invalid":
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
export async function serviceCall<T>(
  dialIn: Pick<DialInChannel, "request">,
  deviceId: string,
  body: ServiceBody,
  opts: CallOptions,
  parseResult: (result: unknown) => T,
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
    const consent = e.kind === "consent_needed";
    if (
      Array.isArray(res) ||
      Array.isArray(e) ||
      Object.keys(res).length !== 2 ||
      !Object.hasOwn(res, "ok") ||
      !Object.hasOwn(res, "error") ||
      !Object.hasOwn(e, "kind") ||
      !Object.hasOwn(e, "message") ||
      ![
        "answer_not_sent",
        "consent_needed",
        "invalid",
        "unsupported",
        "denied",
        "files_needed",
        "error",
      ].includes(e.kind) ||
      Object.keys(e).length !== (consent ? 5 : 2) ||
      (consent &&
        (!Object.hasOwn(e, "reason") ||
          !Object.hasOwn(e, "key") ||
          !Object.hasOwn(e, "digest") ||
          !matchesConsentRefusal(body, e.key, e.digest)))
    )
      throw invalidAnswer(body.op, "unexpected service error fields");
    if (e.kind === "answer_not_sent") {
      if (
        body.op !== "service.request" ||
        body.admission?.action.kind !== "answer" ||
        e.message !== "The answer was cancelled before dispatch."
      )
        throw invalidAnswer(body.op, "unexpected cancellation");
      throw new DeviceRequestNotSentError(e.message);
    }
    throw serviceFailure(e, body.op);
  }
  // Service failures have their own kinds, but successes use the strict device envelope.
  try {
    const answer = parseDeviceFrame(raw, "res");
    if (!answer.ok) throw new TypeError("expected a successful response");
    return parseResult(answer.result);
  } catch (error) {
    throw invalidAnswer(body.op, error);
  }
}

/** Stops and event acknowledgements have no payload, but must explicitly confirm success. */
export function parseServiceAck(result: unknown): void {
  if (result !== null) throw new TypeError("expected a null acknowledgement");
}
