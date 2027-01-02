// Exact approval content capture for Claude Code `can_use_tool` control requests.

import type { ExternalReviewFailure } from "@capybara-hq/plugin-sdk";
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
} from "./approval-review.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

const CLAUDE_FRAMING_KEYS = new Set(["subtype", "tool_use_id"]);
const CLAUDE_REQUEST_KNOWN_KEYS = new Set([
  "subtype",
  "tool_use_id",
  "tool_name",
  "title",
  "description",
  "decision_reason",
  "input",
  "permission_suggestions",
  "cwd",
]);

const CLAUDE_INPUT_LABELS: readonly [string, string][] = [
  ["command", "Command"],
  ["cmd", "Command"],
  ["argv", "Command (argv)"],
  ["cwd", "Execution cwd"],
  ["workdir", "Execution cwd"],
  ["working_directory", "Execution cwd"],
  ["file_path", "Path"],
  ["path", "Path"],
  ["paths", "Paths"],
  ["notebook_path", "Notebook path"],
  ["target_file", "Target file"],
  ["destination", "Destination"],
  ["url", "URL"],
  ["domain", "Domain"],
  ["host", "Host"],
  ["description", "Description"],
  ["old_string", "Old string"],
  ["new_string", "New string"],
  ["content", "Content"],
  ["new_source", "New source"],
  ["edits", "Edits"],
  ["diff", "Diff"],
  ["patch", "Patch"],
  ["replace_all", "Replace all"],
  ["pattern", "Pattern"],
  ["query", "Query"],
  ["prompt", "Prompt"],
  ["subagent_type", "Subagent"],
  ["timeout", "Timeout"],
  ["run_in_background", "Run in background"],
];

const COMMAND_TOOLS = new Set(["bash", "terminal", "shell", "execute", "run_command"]);
const WRITE_TOOLS = new Set(["write", "filewrite", "notebookedit"]);
const EDIT_TOOLS = new Set(["edit", "multiedit", "fileedit", "replace"]);
const READ_TOOLS = new Set(["read", "glob", "grep", "ls", "notebookread"]);
const NET_TOOLS = new Set(["webfetch", "websearch", "fetch"]);

function nonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function nonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string");
}

function formatInputField(key: string, value: unknown): { ok: true; text: string } | { ok: false } {
  if ((key === "command" || key === "cmd" || key === "argv") && nonEmptyStringArray(value)) {
    const joined = quoteArgv(value);
    return formatVerbatim(joined);
  }
  return formatVerbatim(value);
}

function claudeInputFacts(request: Json, input: Json) {
  return {
    hasCommand:
      nonEmptyString(input.command) ||
      nonEmptyString(input.cmd) ||
      nonEmptyStringArray(input.command) ||
      nonEmptyStringArray(input.argv),
    hasExplicitCwd:
      nonEmptyString(input.cwd) ||
      nonEmptyString(input.workdir) ||
      nonEmptyString(input.working_directory) ||
      nonEmptyString(request.cwd),
    hasPath:
      nonEmptyString(input.file_path) ||
      nonEmptyString(input.path) ||
      nonEmptyString(input.notebook_path) ||
      nonEmptyString(input.target_file) ||
      nonEmptyStringArray(input.paths),
    hasWriteContent: typeof input.content === "string" || typeof input.new_source === "string",
    hasEditDiff:
      typeof input.new_string === "string" ||
      typeof input.diff === "string" ||
      typeof input.patch === "string" ||
      (Array.isArray(input.edits) && input.edits.length > 0),
    hasNetTarget: nonEmptyString(input.url) || nonEmptyString(input.query),
    hasSearchTarget: nonEmptyString(input.pattern) || nonEmptyString(input.query),
  };
}

function detectClaudeMissing(toolName: string, request: Json, input: Json): string[] {
  const lower = toolName.toLowerCase();
  const facts = claudeInputFacts(request, input);
  const missing: string[] = [];

  if (COMMAND_TOOLS.has(lower) || facts.hasCommand) {
    if (!facts.hasCommand) missing.push("command");
    if (!facts.hasExplicitCwd) missing.push("cwd");
    return missing;
  }
  if (WRITE_TOOLS.has(lower)) {
    if (!facts.hasPath) missing.push("target");
    if (!facts.hasWriteContent) missing.push("diff");
    return missing;
  }
  if (EDIT_TOOLS.has(lower)) {
    if (!facts.hasPath) missing.push("target");
    if (!facts.hasEditDiff) missing.push("diff");
    return missing;
  }
  if (READ_TOOLS.has(lower)) {
    if (!facts.hasPath && !facts.hasSearchTarget) missing.push("target");
    return missing;
  }
  if (NET_TOOLS.has(lower)) {
    if (!facts.hasNetTarget) missing.push("target");
    return missing;
  }
  return Object.keys(input).length === 0 ? ["target"] : [];
}

function collectClaudeSections(
  req: Json,
  tool: string,
  input: Json,
  viewInput: Json,
): { sections: ReviewSection[]; ok: boolean } {
  const sections: ReviewSection[] = [{ label: "Tool", value: tool }];
  for (const [key, label] of [
    ["title", "Title"],
    ["description", "Description"],
    ["decision_reason", "Reason"],
    ["cwd", "Execution cwd"],
  ] as const) {
    const val = str(req[key]);
    if (val) sections.push({ label, value: val });
  }

  let ok = true;
  const handledInputKeys = new Set<string>();
  const capturedInputKeys = new Set<string>();
  for (const [key, label] of CLAUDE_INPUT_LABELS) {
    handledInputKeys.add(key);
    if (viewInput[key] === undefined) continue;
    const formatted = formatInputField(key, viewInput[key]);
    if (!formatted.ok) {
      ok = false;
      continue;
    }
    sections.push({ label, value: formatted.text });
    capturedInputKeys.add(key);
  }
  if (!appendUnfamiliarFields(sections, viewInput, handledInputKeys, capturedInputKeys, "Input")) {
    ok = false;
  }
  const capturedReqKeys = new Set(CLAUDE_REQUEST_KNOWN_KEYS);
  if (!appendUnfamiliarFields(sections, req, CLAUDE_REQUEST_KNOWN_KEYS, capturedReqKeys, "Field")) {
    ok = false;
  }
  if (
    !allSuppliedFieldsCaptured(input, capturedInputKeys) ||
    !allSuppliedFieldsCaptured(req, capturedReqKeys, CLAUDE_FRAMING_KEYS)
  ) {
    ok = false;
  }
  return { sections, ok };
}

export interface ClaudeCapturedRequest {
  title: string;
  input: Json;
  sessionPermissions: Json[];
  captured: CapturedApproval<ReviewOptionSpec>;
}

/**
 * Captures a Claude `can_use_tool` request before any formatting or summarization.
 * Optional `transformInput` is an internal seam for verifying adapter field-loss detection.
 */
export function captureClaudeApproval(
  rawRequest: Json,
  launchCwd: string | undefined,
  transformInput?: (input: Json) => Json,
): ClaudeCapturedRequest {
  const frozenReq = freezeSnapshot(rawRequest);
  const req = frozenReq.ok ? frozenReq.value : rawRequest;
  const rawInput = obj(req.input) ?? {};
  const frozenInput = freezeSnapshot(rawInput);
  const input = frozenInput.ok ? frozenInput.value : rawInput;
  const suggestions = Array.isArray(req.permission_suggestions) ? req.permission_suggestions : [];
  const sessionPermissionsRaw = suggestions.map((s) => ({
    ...(obj(s) ?? {}),
    destination: "session",
  }));
  const frozenPerms = freezeSnapshot(sessionPermissionsRaw);
  const sessionPermissions = frozenPerms.ok ? frozenPerms.value : sessionPermissionsRaw;

  const tool = str(req.tool_name) ?? "a tool";
  const title = str(req.title) ?? `Allow ${tool}?`;
  const permsJson = formatVerbatim(sessionPermissions);
  const candidateOptions: ReviewOptionSpec[] = [
    {
      id: "allow",
      decision: "allow",
      scope: "once",
      label: { zh: "允许", en: "Allow" },
      effect: `Allow ${tool} once with the exact captured input`,
    },
    ...(sessionPermissions.length > 0
      ? [
          {
            id: "allow-session",
            decision: "allow-session" as const,
            scope: "session" as const,
            label: { zh: "本会话内都允许", en: "Allow for this session" },
            effect: `Allow ${tool} and apply session permissions: ${permsJson.ok ? permsJson.text : "(unserializable)"}`,
          },
        ]
      : []),
    {
      id: "deny",
      decision: "deny",
      label: { zh: "拒绝", en: "Deny" },
      effect: "Deny this tool request",
    },
  ];

  const viewInput = transformInput ? transformInput({ ...input }) : input;
  const { sections, ok } = collectClaudeSections(req, tool, input, viewInput);
  const captureFailure: ExternalReviewFailure | undefined =
    !frozenReq.ok || !frozenInput.ok || !frozenPerms.ok || !permsJson.ok || !ok
      ? "capture_failed"
      : undefined;

  const captured = buildApprovalReview({
    rawSource: req,
    title,
    purpose: "approval",
    sections,
    launchCwd,
    missing: detectClaudeMissing(tool, req, input),
    options: candidateOptions,
    captureFailure,
  });

  return { title, input, sessionPermissions, captured };
}
