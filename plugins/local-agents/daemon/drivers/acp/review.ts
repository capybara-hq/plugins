// Exact approval content capture for ACP `session/request_permission` requests.

import type {
  AnswerDecision,
  ExternalReviewFailure,
  ExternalReviewScope,
  LocalizedName,
} from "@capybara-hq/plugin-sdk";
import type { RequestPurpose } from "../../protocol.js";
import { type Json, obj, str } from "../acp-settings.js";
import {
  buildApprovalReview,
  type CapturedApproval,
  DESCRIPTION_ONLY_KEYS,
  freezeSnapshot,
  type ReviewOptionSpec,
} from "../approval-review.js";

export interface AcpOptionCandidate extends ReviewOptionSpec {
  rawOptionId: string;
  rawKind: string | undefined;
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function nonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string");
}

function isPlainTextContentBlock(raw: unknown): boolean {
  const b = obj(raw);
  return b?.type === "content" && obj(b.content)?.type === "text";
}

function inspectDiffBlocks(content: unknown) {
  const diffs = Array.isArray(content)
    ? content.map(obj).filter((b): b is Json => b?.type === "diff")
    : [];
  const hasIncompletePath = diffs.some((b) => !nonEmptyString(b.path));
  const hasIncompleteNewText = diffs.some((b) => typeof b.newText !== "string");
  return { count: diffs.length, hasIncompletePath, hasIncompleteNewText };
}

function hasRawInputEditDiff(rawInput: Json | undefined): boolean {
  if (!rawInput) return false;
  if (typeof rawInput.old_string === "string" && typeof rawInput.new_string === "string")
    return true;
  if (typeof rawInput.oldText === "string" && typeof rawInput.newText === "string") return true;
  if (nonEmptyString(rawInput.diff) || nonEmptyString(rawInput.patch)) return true;
  if (
    Array.isArray(rawInput.edits) &&
    rawInput.edits.length > 0 &&
    rawInput.edits.every((e) => {
      const eo = obj(e);
      return (
        eo !== undefined && typeof eo.old_string === "string" && typeof eo.new_string === "string"
      );
    })
  ) {
    return true;
  }
  if (Array.isArray(rawInput.changes) && rawInput.changes.length > 0) return true;
  if (obj(rawInput.fileChanges) && Object.keys(rawInput.fileChanges as Json).length > 0)
    return true;
  return (
    typeof rawInput.content === "string" ||
    typeof rawInput.new_content === "string" ||
    typeof rawInput.replacement === "string"
  );
}

function hasRawInputPath(rawInput: Json | undefined): boolean {
  if (!rawInput) return false;
  return (
    nonEmptyString(rawInput.file_path) ||
    nonEmptyString(rawInput.path) ||
    nonEmptyString(rawInput.target_file) ||
    nonEmptyString(rawInput.destination) ||
    nonEmptyStringArray(rawInput.paths)
  );
}

function hasLocationPath(call: Json): boolean {
  return (
    Array.isArray(call.locations) && call.locations.some((loc) => nonEmptyString(obj(loc)?.path))
  );
}

function hasConcreteContent(call: Json, diffs: ReturnType<typeof inspectDiffBlocks>): boolean {
  if (!Array.isArray(call.content) || call.content.length === 0) return false;
  if (diffs.count > 0) return !diffs.hasIncompletePath && !diffs.hasIncompleteNewText;
  return call.content.some((block) => !isPlainTextContentBlock(block));
}

function acpCallFacts(call: Json) {
  const rawInput = obj(call.rawInput);
  const diffs = inspectDiffBlocks(call.content);
  const hasCommand =
    rawInput !== undefined &&
    (nonEmptyString(rawInput.command) ||
      nonEmptyString(rawInput.cmd) ||
      nonEmptyStringArray(rawInput.command) ||
      nonEmptyStringArray(rawInput.argv));
  const hasExplicitCwd =
    nonEmptyString(call.cwd) ||
    (rawInput !== undefined &&
      (nonEmptyString(rawInput.cwd) ||
        nonEmptyString(rawInput.workdir) ||
        nonEmptyString(rawInput.working_directory)));
  const hasPath =
    diffs.count > 0 ? !diffs.hasIncompletePath : hasLocationPath(call) || hasRawInputPath(rawInput);
  const hasDiff = diffs.count > 0 ? !diffs.hasIncompleteNewText : hasRawInputEditDiff(rawInput);
  const hasNetTarget =
    rawInput !== undefined &&
    (nonEmptyString(rawInput.url) ||
      nonEmptyString(rawInput.uri) ||
      nonEmptyString(rawInput.host) ||
      nonEmptyString(rawInput.hostname) ||
      nonEmptyString(rawInput.endpoint) ||
      nonEmptyString(rawInput.target));
  const hasNonDescInput =
    (rawInput !== undefined &&
      Object.keys(rawInput).some(
        (k) => !DESCRIPTION_ONLY_KEYS.has(k) && rawInput[k] !== undefined,
      )) ||
    hasConcreteContent(call, diffs) ||
    hasLocationPath(call);
  return {
    hasCommand,
    hasExplicitCwd,
    hasPath,
    hasNetTarget,
    hasDiff,
    hasSearchTarget: nonEmptyString(rawInput?.pattern) || nonEmptyString(rawInput?.query),
    hasNonDescInput,
  };
}

function missingForKind(kind: string | undefined, f: ReturnType<typeof acpCallFacts>): string[] {
  switch (kind) {
    case "execute":
      return [...(f.hasCommand ? [] : ["command"]), ...(f.hasExplicitCwd ? [] : ["cwd"])];
    case "edit":
    case "write":
      return [...(f.hasPath ? [] : ["target"]), ...(f.hasDiff ? [] : ["diff"])];
    case "delete":
    case "move":
      return f.hasPath ? [] : ["target"];
    case "read":
    case "search":
      return f.hasPath || f.hasSearchTarget ? [] : ["target"];
    case "fetch":
      return f.hasNetTarget ? [] : ["target"];
    default:
      if (f.hasCommand) return f.hasExplicitCwd ? [] : ["cwd"];
      return f.hasNonDescInput ? [] : ["target"];
  }
}

function detectAcpMissing(call: Json): string[] {
  return missingForKind(str(call.kind), acpCallFacts(call));
}

function optionScopeFor(decision: AnswerDecision): ExternalReviewScope | undefined {
  if (decision === "allow") return "once";
  if (decision === "allow-session") return "session";
  return undefined;
}

function optionEffectFor(
  decision: AnswerDecision,
  rawOptionId: string,
  rawKind: string | undefined,
): string {
  const kindTag = rawKind ? `, kind: ${rawKind}` : "";
  if (decision === "allow") {
    return `Allow this action once (ACP optionId: ${rawOptionId}${kindTag})`;
  }
  if (decision === "allow-session") {
    return `Allow similar actions for this session (ACP optionId: ${rawOptionId}${kindTag})`;
  }
  if (decision === "cancel") {
    return `Cancel this action (ACP optionId: ${rawOptionId}${kindTag})`;
  }
  return `Deny this action (ACP optionId: ${rawOptionId}${kindTag})`;
}

export function buildAcpOptionCandidates(
  shown: readonly { id: string; decision: AnswerDecision; label: LocalizedName }[],
  rawMap: ReadonlyMap<string, string>,
  rawKinds: ReadonlyMap<string, string | undefined>,
): AcpOptionCandidate[] {
  return shown.map((o) => {
    const rawOptionId = rawMap.get(o.id) ?? o.id;
    const rawKind = rawKinds.get(o.id);
    const scope = optionScopeFor(o.decision);
    return {
      id: o.id,
      decision: o.decision,
      label: o.label,
      ...(scope !== undefined && { scope }),
      effect: optionEffectFor(o.decision, rawOptionId, rawKind),
      rawOptionId,
      rawKind,
    };
  });
}

/** Captures an ACP permission request before any truncation or summarization. */
export function captureAcpApproval(args: {
  rawParams: Json;
  rawCall: Json;
  title: string;
  purpose: RequestPurpose;
  options: readonly AcpOptionCandidate[];
  launchCwd: string | undefined;
}): CapturedApproval<AcpOptionCandidate> {
  const frozenParams = freezeSnapshot(args.rawParams);
  const rawParams = frozenParams.ok ? frozenParams.value : args.rawParams;
  const frozenCall = freezeSnapshot(args.rawCall);
  const rawCall = frozenCall.ok ? frozenCall.value : args.rawCall;

  const tool = str(rawCall.kind) ?? str(rawCall.title) ?? "acp_tool";
  const details: Record<string, unknown> = {
    ...(rawParams.options !== undefined && { rawOptions: rawParams.options }),
  };
  const captureFailure: ExternalReviewFailure | undefined =
    frozenParams.ok && frozenCall.ok ? undefined : "capture_failed";

  return buildApprovalReview({
    tool,
    input: rawCall,
    details,
    rawSources: [rawParams],
    title: args.title,
    purpose: args.purpose,
    launchCwd: args.launchCwd,
    missing: detectAcpMissing(rawCall),
    options: args.options,
    captureFailure,
  });
}
