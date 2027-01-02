import type {
  AnswerDecision,
  ExternalReview,
  ExternalReviewFailure,
  ExternalReviewScope,
} from "@capybara-hq/plugin-sdk";
import type { RequestPurpose } from "../protocol.js";
import { buildApprovalReview, freezeSnapshot, type ReviewOptionSpec } from "./approval-review.js";
import { type FileMaterialLookup, hashNormalizedChanges } from "./codex-file-cache.js";
import { summarize } from "./process.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

type Label = { zh: string; en: string };
const ALLOW: Label = { zh: "允许", en: "Allow" };
const ALLOW_TURN: Label = { zh: "本轮允许", en: "Allow for this turn" };
const ALLOW_SESSION: Label = { zh: "本会话内都允许", en: "Allow for this session" };
const DENY: Label = { zh: "拒绝并继续", en: "Deny and continue" };
const ABORT: Label = { zh: "拒绝并停止本轮", en: "Deny and stop this turn" };

/** Official Codex 0.171 `NetworkApprovalProtocol` wire values. */
const KNOWN_NETWORK_PROTOCOLS: ReadonlySet<string> = new Set([
  "http",
  "https",
  "socks5Tcp",
  "socks5Udp",
]);

interface CodexOptionSpec extends ReviewOptionSpec {
  result: unknown;
}

/** One server request as the person sees it: each option carries the result it answers with. */
export interface CodexAsk {
  unavailable?: true;
  purpose?: RequestPurpose;
  title: string;
  detail?: string;
  review?: ExternalReview;
  options: {
    id: string;
    decision: AnswerDecision;
    label: Label;
    result: unknown;
  }[];
}

function buildApprovalOptionTable(
  modern: boolean,
  isNetwork: boolean,
  networkTarget: { host: string; protocol: string } | undefined,
): Map<string, CodexOptionSpec> {
  const targetDesc =
    networkTarget !== undefined
      ? `host ${networkTarget.host} (protocol: ${networkTarget.protocol}, port not provided)`
      : "the requested network target";
  const allowKey = modern ? "accept" : "approved";
  const sessionKey = modern ? "acceptForSession" : "approved_for_session";
  const denyKey = modern ? "decline" : "denied";
  const cancelKey = modern ? "cancel" : "abort";
  const denyResult = modern
    ? { decision: "decline" }
    : { decision: { denied: { rejection: "The person denied this request." } } };

  return new Map<string, CodexOptionSpec>([
    [
      allowKey,
      {
        id: "accept",
        decision: "allow",
        scope: isNetwork ? "turn" : "once",
        label: isNetwork ? ALLOW_TURN : ALLOW,
        effect: isNetwork
          ? `Allow network access to ${targetDesc} for this turn (decision: ${allowKey}; pending requests to the same target may be approved together)`
          : `Approve this action once (decision: ${allowKey})`,
        result: { decision: allowKey },
      },
    ],
    [
      sessionKey,
      {
        id: "accept-session",
        decision: "allow-session",
        scope: "session",
        label: ALLOW_SESSION,
        effect: isNetwork
          ? `Allow network access to ${targetDesc} for this entire session (decision: ${sessionKey}; pending requests to the same target may be approved together)`
          : `Approve similar actions for this session (decision: ${sessionKey})`,
        result: { decision: sessionKey },
      },
    ],
    [
      denyKey,
      {
        id: "decline",
        decision: "deny",
        label: DENY,
        effect: `Decline and continue the turn (decision: ${denyKey})`,
        result: denyResult,
      },
    ],
    [
      cancelKey,
      {
        id: "abort",
        decision: "cancel",
        label: ABORT,
        effect: `Decline and stop this turn (decision: ${cancelKey})`,
        result: { decision: cancelKey },
      },
    ],
  ]);
}

function decisionKeyOf(raw: unknown, modern: boolean): string | undefined {
  if (typeof raw === "string") return raw;
  if (!modern && obj(raw) && "denied" in (raw as Json)) return "denied";
  return undefined;
}

function resolveApprovalOptions(
  rawParams: Json,
  modern: boolean,
  isNetwork: boolean,
  networkTarget?: { host: string; protocol: string },
): { options: CodexOptionSpec[]; invalid: boolean } {
  const table = buildApprovalOptionTable(modern, isNetwork, networkTarget);
  if (!("availableDecisions" in rawParams) || rawParams.availableDecisions === undefined) {
    return { options: [...table.values()], invalid: false };
  }
  if (!Array.isArray(rawParams.availableDecisions)) {
    return { options: [], invalid: true };
  }
  const seen = new Set<string>();
  const matched: CodexOptionSpec[] = [];
  for (const item of rawParams.availableDecisions) {
    const key = decisionKeyOf(item, modern);
    if (!key) continue;
    const spec = table.get(key);
    if (!spec || seen.has(spec.id)) continue;
    seen.add(spec.id);
    matched.push(spec);
  }
  return { options: matched, invalid: false };
}

const join = (...parts: (string | undefined | null | false)[]): string =>
  parts.filter((x): x is string => typeof x === "string" && x !== "").join("\n\n");

/**
 * The server requests that are callbacks of the protocol, not decisions for a person: a tool
 * Capybara registers (none), a ChatGPT token Capybara holds (none), an attestation it signs
 * (none). They are refused; every other request goes to the person.
 */
const NOT_FOR_A_PERSON = new Set([
  "item/tool/call",
  "account/chatgptAuthTokens/refresh",
  "attestation/generate",
]);

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function hasCommandValue(value: unknown): boolean {
  return nonEmptyString(value) || (isStringArray(value) && value.length > 0);
}

function inspectFileChanges(raw: unknown): {
  present: boolean;
  hasTarget: boolean;
  hasDiff: boolean;
  incomplete: boolean;
} {
  if (raw === undefined)
    return { present: false, hasTarget: false, hasDiff: false, incomplete: false };
  const map = obj(raw);
  if (map) {
    const entries = Object.entries(map);
    if (entries.length === 0)
      return { present: true, hasTarget: false, hasDiff: false, incomplete: false };
    let allHaveDiff = true;
    for (const [path, change] of entries) {
      if (
        !nonEmptyString(path) ||
        change === null ||
        change === undefined ||
        (typeof change === "object" && Object.keys(change as Json).length === 0)
      ) {
        allHaveDiff = false;
      }
    }
    return { present: true, hasTarget: true, hasDiff: allHaveDiff, incomplete: !allHaveDiff };
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0)
      return { present: true, hasTarget: false, hasDiff: false, incomplete: false };
    const allHavePath = raw.every((c) => nonEmptyString(obj(c)?.path));
    const allHaveDiff = raw.every((c) => typeof obj(c)?.diff === "string");
    return {
      present: true,
      hasTarget: allHavePath,
      hasDiff: allHaveDiff,
      incomplete: !allHavePath || !allHaveDiff,
    };
  }
  return { present: true, hasTarget: false, hasDiff: false, incomplete: true };
}

function finalizeReviewedAsk(args: {
  method: string;
  rawParams: Json;
  details?: Record<string, unknown> | undefined;
  rawSources?: readonly unknown[] | undefined;
  purpose?: RequestPurpose | undefined;
  title: string;
  missing: string[];
  options: CodexOptionSpec[];
  launchCwd?: string | undefined;
  initialFailure?: ExternalReviewFailure | undefined;
}): CodexAsk {
  const built = buildApprovalReview({
    tool: args.method,
    input: args.rawParams,
    details: args.details,
    rawSources: args.rawSources ?? [args.rawParams],
    title: args.title,
    purpose: args.purpose,
    launchCwd: args.launchCwd,
    missing: args.missing,
    options: args.options,
    captureFailure: args.initialFailure,
  });
  if (built.kind === "unavailable") {
    return {
      unavailable: true,
      ...(args.purpose !== undefined && { purpose: args.purpose }),
      title: args.title,
      options: [],
    };
  }
  return {
    ...(args.purpose !== undefined && { purpose: args.purpose }),
    title: args.title,
    review: built.review,
    options: built.options.map(({ id, decision, label, result }) => ({
      id,
      decision,
      label,
      result,
    })),
  };
}

function buildCommandAsk(
  method: "item/commandExecution/requestApproval" | "execCommandApproval",
  rawParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  const modern = method === "item/commandExecution/requestApproval";
  const details: Record<string, unknown> = {};
  const missing: string[] = [];
  let failure = initialFailure;

  const isNetwork = rawParams.networkApprovalContext != null;
  let networkTarget: { host: string; protocol: string } | undefined;
  if (isNetwork) {
    const netCtx = obj(rawParams.networkApprovalContext);
    const host = nonEmptyString(netCtx?.host) ? (netCtx?.host as string) : undefined;
    const rawProtocol = nonEmptyString(netCtx?.protocol) ? (netCtx?.protocol as string) : undefined;
    const protocol =
      rawProtocol !== undefined && KNOWN_NETWORK_PROTOCOLS.has(rawProtocol)
        ? rawProtocol
        : undefined;
    if (host && protocol) networkTarget = { host, protocol };
    details.networkApproval = {
      host: host ?? null,
      protocol: rawProtocol ?? null,
      port: null,
      note: "Port is not provided by the network approval context; pending requests to the same target may be approved together.",
    };
    if (!host || !protocol) missing.push("target");
  } else {
    if (!hasCommandValue(rawParams.command)) missing.push("command");
    if (!nonEmptyString(rawParams.cwd)) missing.push("cwd");
  }

  const resolved = resolveApprovalOptions(rawParams, modern, isNetwork, networkTarget);
  if (resolved.invalid) failure ??= "capture_failed";

  return finalizeReviewedAsk({
    method,
    rawParams,
    details,
    rawSources: [rawParams],
    purpose: "approval",
    title: isNetwork ? "Allow this network request?" : "Allow this command?",
    missing,
    options: resolved.options,
    launchCwd,
    initialFailure: failure,
  });
}

function inlineMatchesCachedHash(rawParams: Json, expectedHash: string): boolean {
  for (const field of [rawParams.fileChanges, rawParams.changes]) {
    if (field === undefined) continue;
    const parsed = hashNormalizedChanges(field, true);
    if (!parsed.ok || parsed.hash !== expectedHash) return false;
  }
  return true;
}

function buildFileChangeAsk(
  method: "item/fileChange/requestApproval" | "applyPatchApproval",
  rawParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
  cachedChanges: FileMaterialLookup | undefined,
): CodexAsk {
  const modern = method === "item/fileChange/requestApproval";
  const details: Record<string, unknown> = {};
  let failure = initialFailure;

  const hasInlineChanges = rawParams.fileChanges !== undefined || rawParams.changes !== undefined;
  let fcCached = { present: false, hasTarget: false, hasDiff: false, incomplete: false };
  const rawSources: unknown[] = [rawParams];

  if (
    modern &&
    (!nonEmptyString(rawParams.threadId) ||
      !nonEmptyString(rawParams.turnId) ||
      !nonEmptyString(rawParams.itemId))
  ) {
    failure ??= "capture_failed";
  }

  if (cachedChanges?.kind === "lost") {
    failure ??= cachedChanges.reason;
  } else if (cachedChanges?.kind === "completed") {
    failure ??= "capture_failed";
  } else if (cachedChanges?.kind === "changes") {
    if (hasInlineChanges) {
      if (!inlineMatchesCachedHash(rawParams, cachedChanges.hash)) failure ??= "capture_failed";
    } else {
      details.fileChanges = cachedChanges.changes;
      rawSources.push(cachedChanges.changes);
      fcCached = inspectFileChanges(cachedChanges.changes);
    }
  }

  const fc1 = inspectFileChanges(rawParams.fileChanges);
  const fc2 = inspectFileChanges(rawParams.changes);

  const hasTarget =
    fc1.hasTarget || fc2.hasTarget || fcCached.hasTarget || nonEmptyString(rawParams.grantRoot);
  const anyIncomplete = fc1.incomplete || fc2.incomplete || fcCached.incomplete;
  const hasDiff = !anyIncomplete && (fc1.hasDiff || fc2.hasDiff || fcCached.hasDiff);

  const missing: string[] = [];
  if (!hasTarget) missing.push("target");
  if (!hasDiff) missing.push("diff");

  const resolved = resolveApprovalOptions(rawParams, modern, false);
  if (resolved.invalid) failure ??= "capture_failed";

  return finalizeReviewedAsk({
    method,
    rawParams,
    details,
    rawSources,
    purpose: "approval",
    title: "Allow these file changes?",
    missing,
    options: resolved.options,
    launchCwd,
    initialFailure: failure,
  });
}

function buildPermissionsAsk(
  rawParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  const asked = obj(rawParams.permissions) ?? {};
  const granted = Object.fromEntries(Object.entries(asked).filter(([, v]) => v != null));
  const missing: string[] = [];
  if (Object.keys(granted).length === 0) missing.push("scope");

  const options: CodexOptionSpec[] = [
    {
      id: "grant-turn",
      decision: "allow",
      scope: "turn" as ExternalReviewScope,
      label: ALLOW,
      effect: "Grant grantedPermissions for this entire turn (scope: turn)",
      result: { permissions: granted, scope: "turn" },
    },
    {
      id: "grant-session",
      decision: "allow-session",
      scope: "session",
      label: ALLOW_SESSION,
      effect: "Grant grantedPermissions for this entire session (scope: session)",
      result: { permissions: granted, scope: "session" },
    },
    {
      id: "deny",
      decision: "deny",
      label: DENY,
      effect: "Deny extra permissions (grant empty permissions)",
      result: { permissions: {}, scope: "turn" },
    },
  ];

  return finalizeReviewedAsk({
    method: "item/permissions/requestApproval",
    rawParams,
    details: { grantedPermissions: granted },
    purpose: "approval",
    title: "Allow these extra permissions?",
    missing,
    options,
    launchCwd,
    initialFailure,
  });
}

function buildUserInputQuestion(params: Json): CodexAsk {
  // Questions stay unchanged and carry no approval review.
  const questions = (Array.isArray(params.questions) ? params.questions : [])
    .map(obj)
    .filter((q): q is Json => q !== undefined);
  const q = questions.find((x) => Array.isArray(x.options) && x.options.length > 0);
  const qid = str(q?.id) ?? "";
  const choices = (Array.isArray(q?.options) ? q.options : [])
    .map((o) => str(obj(o)?.label))
    .filter((l): l is string => l !== undefined)
    .slice(0, 7);
  return {
    purpose: "question",
    title: str(q?.header) ?? "Codex asks a question",
    detail: join(...questions.map((x) => str(x.question))),
    options: [
      ...choices.map((label, i) => ({
        id: `choice-${i}`,
        decision: "choice" as const,
        label: { zh: label, en: label },
        result: { answers: { [qid]: { answers: [label] } } },
      })),
      {
        id: "skip",
        decision: "choice" as const,
        label: { zh: "不回答", en: "Skip" },
        result: { answers: {} },
      },
    ],
  };
}

function buildMcpElicitationAsk(
  rawParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  const url = rawParams.mode === "url" ? str(rawParams.url) : undefined;
  const options: CodexOptionSpec[] = [
    ...(url !== undefined
      ? [
          {
            id: "accept",
            decision: "allow" as const,
            scope: "once" as const,
            label: { zh: "已完成", en: "Done" },
            effect: `Confirm URL elicitation once (action: accept, url: ${url})`,
            result: { action: "accept", content: null, _meta: null },
          },
        ]
      : []),
    {
      id: "decline",
      decision: "deny",
      label: DENY,
      effect: "Decline MCP elicitation (action: decline)",
      result: { action: "decline", content: null, _meta: null },
    },
    {
      id: "cancel",
      decision: "cancel",
      label: { zh: "取消", en: "Cancel" },
      effect: "Cancel MCP elicitation (action: cancel)",
      result: { action: "cancel", content: null, _meta: null },
    },
  ];
  return finalizeReviewedAsk({
    method: "mcpServer/elicitation/request",
    rawParams,
    title: `${str(rawParams.serverName) ?? "An MCP server"} asks for input`,
    missing: [],
    options,
    launchCwd,
    initialFailure,
  });
}

function buildUnknownAsk(
  method: string,
  rawParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  // Unknown methods never synthesize an allow option.
  const options: CodexOptionSpec[] = [
    {
      id: "decline",
      decision: "deny",
      label: DENY,
      effect: `Decline unknown Codex request ${method} (decision: decline)`,
      result: { decision: "decline" },
    },
  ];
  return finalizeReviewedAsk({
    method,
    rawParams,
    title: `Codex asks: ${method}`,
    missing: ["scope"],
    options,
    launchCwd,
    initialFailure,
  });
}

/**
 * What the person is asked for a Codex server request (codex-cli 0.171 `ServerRequest`), or
 * undefined for a protocol callback. Captures full verbatim review evidence before formatting.
 */
export function codexAsk(
  method: string,
  params: Json,
  launchCwd?: string,
  cachedChanges?: FileMaterialLookup,
): CodexAsk | undefined {
  if (NOT_FOR_A_PERSON.has(method)) return undefined;
  if (method === "item/tool/requestUserInput") return buildUserInputQuestion(params);

  const frozen = freezeSnapshot(params);
  const rawParams = frozen.ok ? frozen.value : params;
  const initialFailure: ExternalReviewFailure | undefined = frozen.ok
    ? undefined
    : "capture_failed";

  switch (method) {
    case "item/commandExecution/requestApproval":
    case "execCommandApproval":
      return buildCommandAsk(method, rawParams, launchCwd, initialFailure);
    case "item/fileChange/requestApproval":
    case "applyPatchApproval":
      return buildFileChangeAsk(method, rawParams, launchCwd, initialFailure, cachedChanges);
    case "item/permissions/requestApproval":
      return buildPermissionsAsk(rawParams, launchCwd, initialFailure);
    case "mcpServer/elicitation/request":
      return buildMcpElicitationAsk(rawParams, launchCwd, initialFailure);
    default:
      return buildUnknownAsk(method, rawParams, launchCwd, initialFailure);
  }
}

export function itemActivity(item: Json): { title: string; detail?: string } | undefined {
  switch (item.type) {
    case "commandExecution": {
      const command = str(item.command) ?? "";
      return { title: `Run: ${command.slice(0, 120)}`, detail: command };
    }
    case "fileChange": {
      const paths = (Array.isArray(item.changes) ? item.changes : [])
        .map((c) => str(obj(c)?.path))
        .filter((p): p is string => p !== undefined);
      return {
        title: `Edit: ${paths.join(", ").slice(0, 120) || "files"}`,
        detail: paths.join("\n"),
      };
    }
    case "mcpToolCall":
      return {
        title: `${str(item.server) ?? "mcp"}.${str(item.tool) ?? "tool"}`,
        detail: summarize(item.arguments, 4000),
      };
    case "dynamicToolCall":
      return { title: str(item.tool) ?? "Tool", detail: summarize(item.arguments, 4000) };
    case "webSearch":
      return { title: "Web search", detail: summarize(item, 1000) };
    default:
      return undefined;
  }
}

export function itemStatus(item: Json): "done" | "failed" {
  if (item.type === "commandExecution")
    return item.status === "completed" && (item.exitCode === 0 || item.exitCode == null)
      ? "done"
      : "failed";
  return item.status === "failed" || item.status === "declined" ? "failed" : "done";
}

export function completedDetail(item: Json): string | undefined {
  if (item.type === "commandExecution") return str(item.aggregatedOutput) ?? undefined;
  if (item.type === "fileChange")
    return (Array.isArray(item.changes) ? item.changes : [])
      .map((c) => `${str(obj(c)?.path) ?? ""}\n${str(obj(c)?.diff) ?? ""}`)
      .join("\n");
  if (item.type === "mcpToolCall") return summarize(item.result ?? item.error, 4000);
  return undefined;
}
