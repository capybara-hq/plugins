import type {
  AnswerDecision,
  ExternalReview,
  ExternalReviewFailure,
  ExternalReviewScope,
} from "@capybara-hq/plugin-sdk";
import type { RequestPurpose } from "../protocol.js";
import {
  allSuppliedFieldsCaptured,
  appendUnfamiliarFields,
  buildApprovalReview,
  formatVerbatim,
  freezeSnapshot,
  quoteArgv,
  type ReviewOptionSpec,
  type ReviewSection,
} from "./approval-review.js";
import { summarize } from "./process.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

type Label = { zh: string; en: string };
const ALLOW: Label = { zh: "允许", en: "Allow" };
const ALLOW_SESSION: Label = { zh: "本会话内都允许", en: "Allow for this session" };
const DENY: Label = { zh: "拒绝并继续", en: "Deny and continue" };

const CODEX_FRAMING_KEYS = new Set(["threadId", "turnId", "itemId", "callId", "approvalId"]);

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

function modernApprovalOptions(): CodexOptionSpec[] {
  return [
    {
      id: "accept",
      decision: "allow",
      scope: "once",
      label: ALLOW,
      effect: "Accept this action once (decision: accept)",
      result: { decision: "accept" },
    },
    {
      id: "accept-session",
      decision: "allow-session",
      scope: "session",
      label: ALLOW_SESSION,
      effect: "Accept similar actions for this session (decision: acceptForSession)",
      result: { decision: "acceptForSession" },
    },
    {
      id: "decline",
      decision: "deny",
      label: DENY,
      effect: "Decline and continue the turn (decision: decline)",
      result: { decision: "decline" },
    },
    {
      id: "abort",
      decision: "cancel",
      label: { zh: "拒绝并停止本轮", en: "Deny and stop this turn" },
      effect: "Decline and stop this turn (decision: cancel)",
      result: { decision: "cancel" },
    },
  ];
}

function legacyApprovalOptions(): CodexOptionSpec[] {
  return [
    {
      id: "accept",
      decision: "allow",
      scope: "once",
      label: ALLOW,
      effect: "Approve this action once (decision: approved)",
      result: { decision: "approved" },
    },
    {
      id: "accept-session",
      decision: "allow-session",
      scope: "session",
      label: ALLOW_SESSION,
      effect: "Approve similar actions for this session (decision: approved_for_session)",
      result: { decision: "approved_for_session" },
    },
    {
      id: "decline",
      decision: "deny",
      label: DENY,
      effect: "Deny and continue the turn (decision: denied)",
      result: { decision: { denied: { rejection: "The person denied this request." } } },
    },
    {
      id: "abort",
      decision: "cancel",
      label: { zh: "拒绝并停止本轮", en: "Deny and stop this turn" },
      effect: "Deny and stop this turn (decision: abort)",
      result: { decision: "abort" },
    },
  ];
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

function captureField(
  sections: ReviewSection[],
  params: Json,
  key: string,
  label: string,
  handled: Set<string>,
  captured: Set<string>,
  asArgv = false,
): boolean {
  handled.add(key);
  if (params[key] === undefined) return true;
  if (asArgv && isStringArray(params[key])) {
    const quoted = quoteArgv(params[key]);
    const formatted = formatVerbatim(quoted);
    if (!formatted.ok) return false;
    sections.push({ label, value: formatted.text });
    captured.add(key);
    return true;
  }
  const formatted = formatVerbatim(params[key]);
  if (!formatted.ok) return false;
  sections.push({ label, value: formatted.text });
  captured.add(key);
  return true;
}

function captureFileChanges(
  sections: ReviewSection[],
  raw: unknown,
): { ok: boolean; hasDiff: boolean; hasTarget: boolean } {
  if (raw === undefined) return { ok: true, hasDiff: false, hasTarget: false };
  const map = obj(raw);
  if (map) {
    const entries = Object.entries(map);
    if (entries.length === 0) return { ok: true, hasDiff: false, hasTarget: false };
    let hasDiff = true;
    for (const [path, change] of entries) {
      const formatted = formatVerbatim(change);
      if (!formatted.ok) return { ok: false, hasDiff: false, hasTarget: false };
      sections.push({ label: `File change (${path})`, value: formatted.text });
      if (
        change === null ||
        change === undefined ||
        (typeof change === "object" && Object.keys(change as Json).length === 0)
      ) {
        hasDiff = false;
      }
    }
    return { ok: true, hasDiff, hasTarget: true };
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { ok: true, hasDiff: false, hasTarget: false };
    const formatted = formatVerbatim(raw);
    if (!formatted.ok) return { ok: false, hasDiff: false, hasTarget: false };
    sections.push({ label: "File changes", value: formatted.text });
    return { ok: true, hasDiff: true, hasTarget: true };
  }
  const formatted = formatVerbatim(raw);
  if (!formatted.ok) return { ok: false, hasDiff: false, hasTarget: false };
  sections.push({ label: "File changes", value: formatted.text });
  return { ok: true, hasDiff: false, hasTarget: false };
}

function finalizeReviewedAsk(args: {
  rawParams: Json;
  viewParams: Json;
  purpose?: RequestPurpose | undefined;
  title: string;
  sections: ReviewSection[];
  handled: Set<string>;
  captured: Set<string>;
  missing: string[];
  options: CodexOptionSpec[];
  launchCwd?: string | undefined;
  initialFailure?: ExternalReviewFailure | undefined;
}): CodexAsk {
  let captureFailure = args.initialFailure;
  if (
    !appendUnfamiliarFields(
      args.sections,
      args.viewParams,
      new Set([...args.handled, ...CODEX_FRAMING_KEYS]),
      args.captured,
      "Param",
    )
  ) {
    captureFailure ??= "capture_failed";
  }
  if (!allSuppliedFieldsCaptured(args.rawParams, args.captured, CODEX_FRAMING_KEYS)) {
    captureFailure ??= "capture_failed";
  }
  const built = buildApprovalReview({
    rawSource: args.rawParams,
    title: args.title,
    purpose: args.purpose,
    sections: args.sections,
    launchCwd: args.launchCwd,
    missing: args.missing,
    options: args.options,
    captureFailure,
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
  viewParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  const sections: ReviewSection[] = [{ label: "Method", value: method }];
  const handled = new Set<string>();
  const captured = new Set<string>();
  let failure = initialFailure;
  const fields: readonly [string, string, boolean][] = [
    ["reason", "Reason", false],
    ["command", Array.isArray(viewParams.command) ? "Command (argv)" : "Command", true],
    ["cwd", "Execution cwd", false],
    ["parsedCmd", "Parsed command", false],
    ["commandActions", "Command actions", false],
    ["networkApprovalContext", "Network context", false],
    ["proposedExecpolicyAmendment", "Proposed exec policy amendment", false],
    ["proposedNetworkPolicyAmendments", "Proposed network policy amendments", false],
  ];
  for (const [key, label, asArgv] of fields) {
    if (!captureField(sections, viewParams, key, label, handled, captured, asArgv)) {
      failure ??= "capture_failed";
    }
  }
  const missing: string[] = [];
  const hasCommand =
    nonEmptyString(rawParams.command) ||
    (isStringArray(rawParams.command) && rawParams.command.length > 0);
  if (!hasCommand) missing.push("command");
  if (!nonEmptyString(rawParams.cwd)) missing.push("cwd");
  return finalizeReviewedAsk({
    rawParams,
    viewParams,
    purpose: "approval",
    title: "Allow this command?",
    sections,
    handled,
    captured,
    missing,
    options: method === "execCommandApproval" ? legacyApprovalOptions() : modernApprovalOptions(),
    launchCwd,
    initialFailure: failure,
  });
}

function buildFileChangeAsk(
  method: "item/fileChange/requestApproval" | "applyPatchApproval",
  rawParams: Json,
  viewParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  const sections: ReviewSection[] = [{ label: "Method", value: method }];
  const handled = new Set<string>(["fileChanges", "changes"]);
  const captured = new Set<string>();
  let failure = initialFailure;
  for (const [key, label] of [
    ["reason", "Reason"],
    ["grantRoot", "Write root"],
    ["cwd", "Execution cwd"],
  ] as const) {
    if (!captureField(sections, viewParams, key, label, handled, captured)) {
      failure ??= "capture_failed";
    }
  }
  const fc1 = captureFileChanges(sections, viewParams.fileChanges);
  if (viewParams.fileChanges !== undefined) captured.add("fileChanges");
  const fc2 = captureFileChanges(sections, viewParams.changes);
  if (viewParams.changes !== undefined) captured.add("changes");
  if (!fc1.ok || !fc2.ok) failure ??= "capture_failed";

  const hasDiff = fc1.hasDiff || fc2.hasDiff;
  const hasTarget = fc1.hasTarget || fc2.hasTarget || nonEmptyString(rawParams.grantRoot);
  const missing: string[] = [];
  if (!hasTarget) missing.push("target");
  if (!hasDiff) missing.push("diff");

  return finalizeReviewedAsk({
    rawParams,
    viewParams,
    purpose: "approval",
    title: "Allow these file changes?",
    sections,
    handled,
    captured,
    missing,
    options: method === "applyPatchApproval" ? legacyApprovalOptions() : modernApprovalOptions(),
    launchCwd,
    initialFailure: failure,
  });
}

function buildPermissionsAsk(
  rawParams: Json,
  viewParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  const asked = obj(rawParams.permissions) ?? {};
  const granted = Object.fromEntries(Object.entries(asked).filter(([, v]) => v != null));
  const grantedFormatted = formatVerbatim(granted);
  const sections: ReviewSection[] = [
    { label: "Method", value: "item/permissions/requestApproval" },
  ];
  const handled = new Set<string>(["permissions"]);
  const captured = new Set<string>();
  let failure = initialFailure ?? (grantedFormatted.ok ? undefined : "capture_failed");

  for (const [key, label] of [
    ["reason", "Reason"],
    ["cwd", "Execution cwd"],
  ] as const) {
    if (!captureField(sections, viewParams, key, label, handled, captured)) {
      failure ??= "capture_failed";
    }
  }
  if (viewParams.permissions !== undefined) {
    const permFormatted = formatVerbatim(viewParams.permissions);
    if (!permFormatted.ok) failure ??= "capture_failed";
    else {
      sections.push({ label: "Requested permissions", value: permFormatted.text });
      captured.add("permissions");
    }
  }

  const missing: string[] = [];
  if (Object.keys(granted).length === 0) missing.push("scope");
  const permSummary = grantedFormatted.ok ? grantedFormatted.text : "(unserializable)";
  const options: CodexOptionSpec[] = [
    {
      id: "grant-turn",
      decision: "allow",
      scope: "turn" as ExternalReviewScope,
      label: ALLOW,
      effect: `Grant permissions for this entire turn (scope: turn): ${permSummary}`,
      result: { permissions: granted, scope: "turn" },
    },
    {
      id: "grant-session",
      decision: "allow-session",
      scope: "session",
      label: ALLOW_SESSION,
      effect: `Grant permissions for this entire session (scope: session): ${permSummary}`,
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
    rawParams,
    viewParams,
    purpose: "approval",
    title: "Allow these extra permissions?",
    sections,
    handled,
    captured,
    missing,
    options,
    launchCwd,
    initialFailure: failure,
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
  viewParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  const url = rawParams.mode === "url" ? str(rawParams.url) : undefined;
  const sections: ReviewSection[] = [{ label: "Method", value: "mcpServer/elicitation/request" }];
  const handled = new Set<string>();
  const captured = new Set<string>();
  let failure = initialFailure;
  for (const [key, label] of [
    ["serverName", "MCP server"],
    ["mode", "Mode"],
    ["message", "Message"],
    ["url", "URL"],
    ["requestedSchema", "Requested schema"],
  ] as const) {
    if (!captureField(sections, viewParams, key, label, handled, captured)) {
      failure ??= "capture_failed";
    }
  }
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
    rawParams,
    viewParams,
    title: `${str(rawParams.serverName) ?? "An MCP server"} asks for input`,
    sections,
    handled,
    captured,
    missing: [],
    options,
    launchCwd,
    initialFailure: failure,
  });
}

function buildUnknownAsk(
  method: string,
  rawParams: Json,
  viewParams: Json,
  launchCwd: string | undefined,
  initialFailure: ExternalReviewFailure | undefined,
): CodexAsk {
  const sections: ReviewSection[] = [{ label: "Method", value: method }];
  const handled = new Set<string>();
  const captured = new Set<string>();
  const options: CodexOptionSpec[] = [
    {
      id: "accept",
      decision: "allow",
      scope: "once",
      label: ALLOW,
      effect: `Accept unknown Codex request ${method} once (decision: accept)`,
      result: { decision: "accept" },
    },
    {
      id: "decline",
      decision: "deny",
      label: DENY,
      effect: `Decline unknown Codex request ${method} (decision: decline)`,
      result: { decision: "decline" },
    },
  ];
  return finalizeReviewedAsk({
    rawParams,
    viewParams,
    title: `Codex asks: ${method}`,
    sections,
    handled,
    captured,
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
  transformParams?: (p: Json) => Json,
): CodexAsk | undefined {
  if (NOT_FOR_A_PERSON.has(method)) return undefined;
  if (method === "item/tool/requestUserInput") return buildUserInputQuestion(params);

  const frozen = freezeSnapshot(params);
  const rawParams = frozen.ok ? frozen.value : params;
  const initialFailure: ExternalReviewFailure | undefined = frozen.ok
    ? undefined
    : "capture_failed";
  const viewParams = transformParams ? transformParams({ ...rawParams }) : rawParams;

  switch (method) {
    case "item/commandExecution/requestApproval":
    case "execCommandApproval":
      return buildCommandAsk(method, rawParams, viewParams, launchCwd, initialFailure);
    case "item/fileChange/requestApproval":
    case "applyPatchApproval":
      return buildFileChangeAsk(method, rawParams, viewParams, launchCwd, initialFailure);
    case "item/permissions/requestApproval":
      return buildPermissionsAsk(rawParams, viewParams, launchCwd, initialFailure);
    case "mcpServer/elicitation/request":
      return buildMcpElicitationAsk(rawParams, viewParams, launchCwd, initialFailure);
    default:
      return buildUnknownAsk(method, rawParams, viewParams, launchCwd, initialFailure);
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
