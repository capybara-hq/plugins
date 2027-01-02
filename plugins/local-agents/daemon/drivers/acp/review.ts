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
  allSuppliedFieldsCaptured,
  appendUnfamiliarFields,
  buildApprovalReview,
  type CapturedApproval,
  formatVerbatim,
  freezeSnapshot,
  quoteArgv,
  type ReviewOptionSpec,
  type ReviewSection,
} from "../approval-review.js";

export interface AcpOptionCandidate extends ReviewOptionSpec {
  rawOptionId: string;
  rawKind: string | undefined;
}

const ACP_CALL_KNOWN_KEYS = new Set([
  "toolCallId",
  "title",
  "kind",
  "status",
  "rawInput",
  "content",
  "locations",
  "cwd",
]);

const ACP_INPUT_LABELS: readonly [string, string][] = [
  ["command", "Command"],
  ["cmd", "Command"],
  ["argv", "Command (argv)"],
  ["args", "Arguments"],
  ["cwd", "Execution cwd"],
  ["workdir", "Execution cwd"],
  ["working_directory", "Execution cwd"],
  ["file_path", "Path"],
  ["path", "Path"],
  ["paths", "Paths"],
  ["target_file", "Target file"],
  ["destination", "Destination"],
  ["url", "URL"],
  ["uri", "URI"],
  ["host", "Host"],
  ["hostname", "Hostname"],
  ["endpoint", "Endpoint"],
  ["target", "Target"],
  ["description", "Description"],
  ["reason", "Reason"],
  ["old_string", "Old string"],
  ["new_string", "New string"],
  ["oldText", "Old text"],
  ["newText", "New text"],
  ["content", "Content"],
  ["new_content", "New content"],
  ["replacement", "Replacement"],
  ["diff", "Diff"],
  ["patch", "Patch"],
  ["edits", "Edits"],
  ["changes", "Changes"],
  ["fileChanges", "File changes"],
  ["pattern", "Pattern"],
  ["query", "Query"],
];

const DESCRIPTION_ONLY_KEYS = new Set(["description", "title", "reason", "summary", "message"]);

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function nonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string");
}

function captureRawInput(
  sections: ReviewSection[],
  rawInput: unknown,
  viewRawInput: unknown,
): boolean {
  if (rawInput === undefined) return true;
  const rawObj = obj(rawInput);
  const viewObj = obj(viewRawInput);
  if (!rawObj || !viewObj) {
    if (viewRawInput === undefined) return false;
    const formatted = formatVerbatim(viewRawInput);
    if (!formatted.ok) return false;
    sections.push({ label: "Input", value: formatted.text });
    return true;
  }
  const handled = new Set<string>();
  const captured = new Set<string>();
  for (const [key, label] of ACP_INPUT_LABELS) {
    handled.add(key);
    if (viewObj[key] === undefined) continue;
    const val = viewObj[key];
    const formatted =
      (key === "command" || key === "cmd" || key === "argv" || key === "args") &&
      nonEmptyStringArray(val)
        ? formatVerbatim(quoteArgv(val))
        : formatVerbatim(val);
    if (!formatted.ok) return false;
    sections.push({ label, value: formatted.text });
    captured.add(key);
  }
  if (!appendUnfamiliarFields(sections, viewObj, handled, captured, "Input")) return false;
  return allSuppliedFieldsCaptured(rawObj, captured);
}

function captureLocations(sections: ReviewSection[], locations: unknown): boolean {
  if (locations === undefined) return true;
  const formatted = formatVerbatim(locations);
  if (!formatted.ok) return false;
  sections.push({ label: "Locations", value: formatted.text });
  return true;
}

function captureDiffBlock(sections: ReviewSection[], block: Json, index: number): boolean {
  const path = str(block.path);
  if (path !== undefined) sections.push({ label: `Diff[${index}] path`, value: path });
  for (const key of ["oldText", "newText"] as const) {
    if (block[key] === undefined) continue;
    const f = formatVerbatim(block[key]);
    if (!f.ok) return false;
    sections.push({ label: `Diff[${index}] ${key}`, value: f.text });
  }
  const handled = new Set(["type", "path", "oldText", "newText"]);
  return appendUnfamiliarFields(sections, block, handled, new Set(handled), `Diff[${index}]`);
}

function captureOneContentBlock(sections: ReviewSection[], item: unknown, index: number): boolean {
  const block = obj(item);
  if (block?.type === "diff") return captureDiffBlock(sections, block, index);
  if (block?.type === "content" && obj(block.content)?.type === "text") {
    const f = formatVerbatim(obj(block.content)?.text);
    if (!f.ok) return false;
    sections.push({ label: `Content[${index}]`, value: f.text });
    return true;
  }
  const formatted = formatVerbatim(item);
  if (!formatted.ok) return false;
  sections.push({ label: `Content[${index}]`, value: formatted.text });
  return true;
}

function captureContentBlocks(sections: ReviewSection[], content: unknown): boolean {
  if (content === undefined) return true;
  if (!Array.isArray(content)) {
    const formatted = formatVerbatim(content);
    if (!formatted.ok) return false;
    sections.push({ label: "Content", value: formatted.text });
    return true;
  }
  return content.every((item, i) => captureOneContentBlock(sections, item, i));
}

function hasDiffContent(call: Json, rawInput: Json | undefined): boolean {
  if (Array.isArray(call.content)) {
    for (const raw of call.content) {
      const b = obj(raw);
      if (b?.type === "diff" && typeof b.newText === "string") return true;
    }
  }
  if (!rawInput) return false;
  return (
    typeof rawInput.diff === "string" ||
    typeof rawInput.patch === "string" ||
    typeof rawInput.new_string === "string" ||
    typeof rawInput.newText === "string" ||
    typeof rawInput.content === "string" ||
    typeof rawInput.new_content === "string" ||
    typeof rawInput.replacement === "string" ||
    (Array.isArray(rawInput.edits) && rawInput.edits.length > 0) ||
    (Array.isArray(rawInput.changes) && rawInput.changes.length > 0) ||
    (obj(rawInput.fileChanges) !== undefined &&
      Object.keys(rawInput.fileChanges as Json).length > 0)
  );
}

function hasLocationPath(call: Json): boolean {
  if (Array.isArray(call.locations)) {
    if (call.locations.some((loc) => nonEmptyString(obj(loc)?.path))) return true;
  }
  if (Array.isArray(call.content)) {
    if (call.content.some((c) => obj(c)?.type === "diff" && nonEmptyString(obj(c)?.path))) {
      return true;
    }
  }
  return false;
}

function acpCallFacts(call: Json) {
  const rawInput = obj(call.rawInput);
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
    hasLocationPath(call) ||
    (rawInput !== undefined &&
      (nonEmptyString(rawInput.file_path) ||
        nonEmptyString(rawInput.path) ||
        nonEmptyString(rawInput.target_file) ||
        nonEmptyString(rawInput.destination) ||
        nonEmptyStringArray(rawInput.paths)));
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
    (Array.isArray(call.content) && call.content.length > 0) ||
    (Array.isArray(call.locations) && call.locations.length > 0);
  return {
    hasCommand,
    hasExplicitCwd,
    hasPath,
    hasNetTarget,
    hasDiff: hasDiffContent(call, rawInput),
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

function captureOptionalCallField(
  sections: ReviewSection[],
  rawValue: unknown,
  viewValue: unknown,
  key: string,
  capturedCallKeys: Set<string>,
  capture: (sections: ReviewSection[], view: unknown) => boolean,
): boolean {
  if (viewValue === undefined) return rawValue === undefined;
  if (!capture(sections, viewValue)) return false;
  capturedCallKeys.add(key);
  return true;
}

/**
 * Captures an ACP permission request before any formatting or summarization.
 * Optional `transformCall` is an internal seam for verifying adapter field-loss detection.
 */
export function captureAcpApproval(args: {
  rawCall: Json;
  title: string;
  purpose: RequestPurpose;
  options: readonly AcpOptionCandidate[];
  launchCwd: string | undefined;
  transformCall?: (call: Json) => Json;
}): CapturedApproval<AcpOptionCandidate> {
  const frozen = freezeSnapshot(args.rawCall);
  const rawCall = frozen.ok ? frozen.value : args.rawCall;
  const viewCall = args.transformCall ? args.transformCall({ ...rawCall }) : rawCall;

  let ok = frozen.ok;
  const sections: ReviewSection[] = [];
  const capturedCallKeys = new Set<string>();

  for (const [key, label] of [
    ["title", "Title"],
    ["kind", "Kind"],
    ["toolCallId", "Tool call ID"],
    ["status", "Status"],
    ["cwd", "Execution cwd"],
  ] as const) {
    if (viewCall[key] === undefined) continue;
    const f = formatVerbatim(viewCall[key]);
    if (!f.ok) ok = false;
    else {
      sections.push({ label, value: f.text });
      capturedCallKeys.add(key);
    }
  }

  ok &&= captureOptionalCallField(
    sections,
    rawCall.rawInput,
    viewCall.rawInput,
    "rawInput",
    capturedCallKeys,
    (s, v) => captureRawInput(s, rawCall.rawInput, v),
  );
  ok &&= captureOptionalCallField(
    sections,
    rawCall.locations,
    viewCall.locations,
    "locations",
    capturedCallKeys,
    captureLocations,
  );
  ok &&= captureOptionalCallField(
    sections,
    rawCall.content,
    viewCall.content,
    "content",
    capturedCallKeys,
    captureContentBlocks,
  );
  ok &&= appendUnfamiliarFields(sections, viewCall, ACP_CALL_KNOWN_KEYS, capturedCallKeys, "Field");
  ok &&= allSuppliedFieldsCaptured(rawCall, capturedCallKeys);

  const captureFailure: ExternalReviewFailure | undefined = ok ? undefined : "capture_failed";
  return buildApprovalReview({
    rawSource: rawCall,
    title: args.title,
    purpose: args.purpose,
    sections,
    launchCwd: args.launchCwd,
    missing: detectAcpMissing(rawCall),
    options: args.options,
    captureFailure,
  });
}
