// Exact approval content capture for Claude Code `can_use_tool` control requests.

import type { ExternalReviewFailure } from "@capybara-hq/plugin-sdk";
import {
  buildApprovalReview,
  type CapturedApproval,
  DESCRIPTION_ONLY_KEYS,
  freezeSnapshot,
  type ReviewOptionSpec,
} from "./approval-review.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

const CLAUDE_OMITTED_TOP_KEYS = new Set([
  "subtype",
  "tool_use_id",
  "tool_name",
  "input",
  "permission_suggestions",
]);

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

function hasValidEditDiff(input: Json): boolean {
  if (typeof input.old_string === "string" && typeof input.new_string === "string") return true;
  if (nonEmptyString(input.diff) || nonEmptyString(input.patch)) return true;
  if (Array.isArray(input.edits) && input.edits.length > 0) {
    return input.edits.every((e) => {
      const eo = obj(e);
      return (
        eo !== undefined && typeof eo.old_string === "string" && typeof eo.new_string === "string"
      );
    });
  }
  return false;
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
    hasEditDiff: hasValidEditDiff(input),
    hasNetTarget: nonEmptyString(input.url) || nonEmptyString(input.query),
    hasSearchTarget: nonEmptyString(input.pattern) || nonEmptyString(input.query),
    hasConcreteInput: Object.keys(input).some(
      (k) => !DESCRIPTION_ONLY_KEYS.has(k) && input[k] !== undefined,
    ),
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
  return facts.hasConcreteInput ? [] : ["target"];
}

function extraRequestFields(req: Json): Json | undefined {
  const out: Json = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(req)) {
    if (v === undefined || CLAUDE_OMITTED_TOP_KEYS.has(k)) continue;
    out[k] = v;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

export interface ClaudeCapturedRequest {
  title: string;
  input: Json;
  sessionPermissions: Json[];
  captured: CapturedApproval<ReviewOptionSpec>;
}

/** Captures a Claude `can_use_tool` request before any formatting or summarization. */
export function captureClaudeApproval(
  rawRequest: Json,
  launchCwd: string | undefined,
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
            effect: `Allow ${tool} and apply appliedSessionPermissions for this session`,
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

  const requestExtra = extraRequestFields(req);
  const details: Record<string, unknown> = {
    ...(requestExtra !== undefined && { request: requestExtra }),
    ...(req.permission_suggestions !== undefined && {
      permissionSuggestions: req.permission_suggestions,
    }),
    ...(sessionPermissions.length > 0 && { appliedSessionPermissions: sessionPermissions }),
  };

  const captureFailure: ExternalReviewFailure | undefined =
    !frozenReq.ok || !frozenInput.ok || !frozenPerms.ok ? "capture_failed" : undefined;

  const captured = buildApprovalReview({
    tool,
    input: req.input !== undefined ? req.input : input,
    details,
    rawSources: [req],
    title,
    purpose: "approval",
    launchCwd,
    missing: detectClaudeMissing(tool, req, input),
    options: candidateOptions,
    captureFailure,
  });

  return { title, input, sessionPermissions, captured };
}
