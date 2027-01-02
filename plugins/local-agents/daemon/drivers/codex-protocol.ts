import type {
  AnswerDecision,
  ExternalReview,
  ExternalReviewFailure,
  ExternalReviewScope,
} from "@capybara-hq/plugin-sdk";
import type { RequestPurpose } from "../protocol.js";
import {
  buildApprovalReview,
  createLiveApproval,
  freezeSnapshot,
  type LiveApprovalEntry,
  type ReviewOptionSpec,
} from "./approval-review.js";
import { type JsonRpcPeer, summarize } from "./process.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

type Label = { zh: string; en: string };
const ALLOW: Label = { zh: "允许", en: "Allow" };
const ALLOW_SESSION: Label = { zh: "本会话内都允许", en: "Allow for this session" };
const DENY: Label = { zh: "拒绝并继续", en: "Deny and continue" };
const ABORT: Label = { zh: "拒绝并停止本轮", en: "Deny and stop this turn" };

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

function modernOptionMap(isNetwork: boolean): Map<string, CodexOptionSpec> {
  return new Map<string, CodexOptionSpec>([
    [
      "accept",
      {
        id: "accept",
        decision: "allow",
        scope: isNetwork ? "turn" : "once",
        label: ALLOW,
        effect: isNetwork
          ? "Allow network access for this turn (decision: accept; pending requests to the same target may be approved together)"
          : "Accept this action once (decision: accept)",
        result: { decision: "accept" },
      },
    ],
    [
      "acceptForSession",
      {
        id: "accept-session",
        decision: "allow-session",
        scope: "session",
        label: ALLOW_SESSION,
        effect: isNetwork
          ? "Allow network access for this session (decision: acceptForSession; pending requests to the same target may be approved together)"
          : "Accept similar actions for this session (decision: acceptForSession)",
        result: { decision: "acceptForSession" },
      },
    ],
    [
      "decline",
      {
        id: "decline",
        decision: "deny",
        label: DENY,
        effect: "Decline and continue the turn (decision: decline)",
        result: { decision: "decline" },
      },
    ],
    [
      "cancel",
      {
        id: "abort",
        decision: "cancel",
        label: ABORT,
        effect: "Decline and stop this turn (decision: cancel)",
        result: { decision: "cancel" },
      },
    ],
  ]);
}

function legacyOptionMap(isNetwork: boolean): Map<string, CodexOptionSpec> {
  return new Map<string, CodexOptionSpec>([
    [
      "approved",
      {
        id: "accept",
        decision: "allow",
        scope: isNetwork ? "turn" : "once",
        label: ALLOW,
        effect: isNetwork
          ? "Approve network access for this turn (decision: approved; pending requests to the same target may be approved together)"
          : "Approve this action once (decision: approved)",
        result: { decision: "approved" },
      },
    ],
    [
      "approved_for_session",
      {
        id: "accept-session",
        decision: "allow-session",
        scope: "session",
        label: ALLOW_SESSION,
        effect: isNetwork
          ? "Approve network access for this session (decision: approved_for_session; pending requests to the same target may be approved together)"
          : "Approve similar actions for this session (decision: approved_for_session)",
        result: { decision: "approved_for_session" },
      },
    ],
    [
      "denied",
      {
        id: "decline",
        decision: "deny",
        label: DENY,
        effect: "Deny and continue the turn (decision: denied)",
        result: { decision: { denied: { rejection: "The person denied this request." } } },
      },
    ],
    [
      "abort",
      {
        id: "abort",
        decision: "cancel",
        label: ABORT,
        effect: "Deny and stop this turn (decision: abort)",
        result: { decision: "abort" },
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
): { options: CodexOptionSpec[]; invalid: boolean } {
  const table = modern ? modernOptionMap(isNetwork) : legacyOptionMap(isNetwork);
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
  associatedItem: Json | undefined,
): CodexAsk {
  const modern = method === "item/commandExecution/requestApproval";
  const details: Record<string, unknown> = {};
  const missing: string[] = [];
  let failure = initialFailure;

  const isNetwork = rawParams.networkApprovalContext != null;
  if (isNetwork) {
    const netCtx = obj(rawParams.networkApprovalContext);
    const host = nonEmptyString(netCtx?.host) ? (netCtx?.host as string) : undefined;
    const protocol = nonEmptyString(netCtx?.protocol) ? (netCtx?.protocol as string) : undefined;
    details.networkApproval = {
      host: host ?? null,
      protocol: protocol ?? null,
      note: "Approving this network request applies for this turn; pending requests to the same target may be approved together.",
    };
    if (!host || !protocol) missing.push("target");
  }

  const assoc = associatedItem?.type === "commandExecution" ? associatedItem : undefined;
  if (assoc) {
    details.associatedItem = assoc;
    if (
      rawParams.command !== undefined &&
      assoc.command !== undefined &&
      JSON.stringify(rawParams.command) !== JSON.stringify(assoc.command)
    ) {
      failure ??= "capture_failed";
    }
    if (rawParams.cwd !== undefined && assoc.cwd !== undefined && rawParams.cwd !== assoc.cwd) {
      failure ??= "capture_failed";
    }
  }

  const effectiveCommand = rawParams.command !== undefined ? rawParams.command : assoc?.command;
  const effectiveCwd = rawParams.cwd !== undefined ? rawParams.cwd : assoc?.cwd;
  if (!hasCommandValue(effectiveCommand)) missing.push("command");
  if (!nonEmptyString(effectiveCwd)) missing.push("cwd");

  const resolved = resolveApprovalOptions(rawParams, modern, isNetwork);
  if (resolved.invalid) failure ??= "capture_failed";

  return finalizeReviewedAsk({
    method,
    rawParams,
    details,
    rawSources: assoc ? [rawParams, assoc] : [rawParams],
    purpose: "approval",
    title: "Allow this command?",
    missing,
    options: resolved.options,
    launchCwd,
    initialFailure: failure,
  });
}

function buildFileChangeAsk(
  method: "item/fileChange/requestApproval" | "applyPatchApproval",
  rawParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
  associatedItem: Json | undefined,
): CodexAsk {
  const modern = method === "item/fileChange/requestApproval";
  const details: Record<string, unknown> = {};
  let failure = initialFailure;

  const assoc = associatedItem?.type === "fileChange" ? associatedItem : undefined;
  if (assoc) details.associatedItem = assoc;

  const fc1 = inspectFileChanges(rawParams.fileChanges);
  const fc2 = inspectFileChanges(rawParams.changes);
  const fcAssoc = inspectFileChanges(assoc?.changes);

  const hasTarget =
    fc1.hasTarget || fc2.hasTarget || fcAssoc.hasTarget || nonEmptyString(rawParams.grantRoot);
  const anyIncomplete = fc1.incomplete || fc2.incomplete || fcAssoc.incomplete;
  const hasDiff = !anyIncomplete && (fc1.hasDiff || fc2.hasDiff || fcAssoc.hasDiff);

  const missing: string[] = [];
  if (!hasTarget) missing.push("target");
  if (!hasDiff) missing.push("diff");

  const resolved = resolveApprovalOptions(rawParams, modern, false);
  if (resolved.invalid) failure ??= "capture_failed";

  return finalizeReviewedAsk({
    method,
    rawParams,
    details,
    rawSources: assoc ? [rawParams, assoc] : [rawParams],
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
  associatedItem?: Json,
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
      return buildCommandAsk(method, rawParams, launchCwd, initialFailure, associatedItem);
    case "item/fileChange/requestApproval":
    case "applyPatchApproval":
      return buildFileChangeAsk(method, rawParams, launchCwd, initialFailure, associatedItem);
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

/** Maximum item/started snapshots retained per turn for approval merging; overflow treats items as missing. */
export const CODEX_STARTED_ITEMS_MAX = 200;

interface StartedItemRecord {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly item: Json;
  readonly serialized: string;
}

function startedItemKey(threadId: string, turnId: string, itemId: string): string {
  return JSON.stringify([threadId, turnId, itemId]);
}

/** Bounded per-turn cache of item/started snapshots keyed by (threadId, turnId, itemId). */
export class CodexStartedItems {
  private readonly items = new Map<string, StartedItemRecord>();

  clear(): void {
    this.items.clear();
  }

  /**
   * Records a `fileChange` or `commandExecution` item snapshot.
   * Returns `{ invalidate: true }` whenever an open request for that item should be closed.
   */
  record(
    threadId: string,
    turnId: string,
    item: Json,
  ): { itemId: string; invalidate: boolean } | undefined {
    if (item.type !== "fileChange" && item.type !== "commandExecution") return undefined;
    const itemId = str(item.id);
    if (!itemId) return undefined;
    const key = startedItemKey(threadId, turnId, itemId);
    const frozen = freezeSnapshot(item);
    const serialized = frozen.ok ? JSON.stringify(frozen.value) : "";
    const existing = this.items.get(key);
    if (existing) {
      if (existing.serialized === serialized) return { itemId, invalidate: false };
      if (frozen.ok) {
        this.items.set(key, { threadId, turnId, itemId, item: frozen.value, serialized });
      } else {
        this.items.delete(key);
      }
      return { itemId, invalidate: true };
    }
    if (frozen.ok && this.items.size < CODEX_STARTED_ITEMS_MAX) {
      this.items.set(key, { threadId, turnId, itemId, item: frozen.value, serialized });
    }
    return { itemId, invalidate: true };
  }

  lookup(params: Json): Json | undefined {
    const threadId = str(params.threadId);
    const turnId = str(params.turnId);
    const itemId = str(params.itemId);
    if (!threadId || !turnId || !itemId) return undefined;
    const record = this.items.get(startedItemKey(threadId, turnId, itemId));
    if (!record) return undefined;
    if (record.threadId !== threadId || record.turnId !== turnId || record.itemId !== itemId) {
      return undefined;
    }
    return record.item;
  }
}

/** Responds immediately with a protocol refusal/cancellation for a request outside the active thread/turn. */
export function refuseForeignCodexRequest(
  peer: JsonRpcPeer,
  id: number | string,
  ask: CodexAsk,
): void {
  const refusal =
    ask.options.find((o) => o.decision === "deny") ??
    ask.options.find((o) => o.decision === "cancel");
  if (refusal) peer.respond(id, refusal.result);
  else if (ask.purpose === "question") peer.respond(id, { answers: {} });
  else peer.respondError(id, -32000, "Request does not belong to the active session or turn.");
}

/** Builds an immutable one-shot LiveApprovalEntry bound to a Codex peer and native RPC ID. */
export function buildCodexLiveApproval(args: {
  requestId: string;
  peer: JsonRpcPeer;
  rpcId: number | string;
  epoch: number;
  params: Json;
  ask: CodexAsk;
}): LiveApprovalEntry {
  const wireByOption = new Map<string, unknown>();
  for (const o of args.ask.options) {
    const frozenWire = freezeSnapshot(o.result);
    wireByOption.set(o.id, frozenWire.ok ? frozenWire.value : o.result);
  }
  const boundPeer = args.peer;
  const boundRpcId = args.rpcId;
  const nativeThreadId = str(args.params.threadId);
  const nativeTurnId = str(args.params.turnId);
  const nativeItemId = str(args.params.itemId);
  return createLiveApproval({
    requestId: args.requestId,
    identity: {
      peer: boundPeer,
      epoch: args.epoch,
      nativeRequestId: boundRpcId,
      ...(nativeThreadId !== undefined && { nativeThreadId }),
      ...(nativeTurnId !== undefined && { nativeTurnId }),
      ...(nativeItemId !== undefined && { nativeItemId }),
    },
    options: args.ask.options,
    review: args.ask.review,
    deliver: (optId) => {
      boundPeer.respond(boundRpcId, wireByOption.get(optId));
    },
  });
}
