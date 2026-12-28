import type { RequestPurpose } from "../protocol.js";
import { summarize } from "./process.js";

type Json = Record<string, unknown>;
const obj = (x: unknown): Json | undefined =>
  typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Json) : undefined;
const str = (x: unknown): string | undefined => (typeof x === "string" ? x : undefined);

type Label = { zh: string; en: string };
const ALLOW: Label = { zh: "允许", en: "Allow" };
const ALLOW_SESSION: Label = { zh: "本会话内都允许", en: "Allow for this session" };
const DENY: Label = { zh: "拒绝并继续", en: "Deny and continue" };

/** One server request as the person sees it: each option carries the result it answers with. */
export interface CodexAsk {
  purpose?: RequestPurpose;
  title: string;
  detail: string;
  options: {
    id: string;
    decision: import("@capybara-hq/plugin-sdk").AnswerDecision;
    label: Label;
    result: unknown;
  }[];
}

function approvalOptions(): CodexAsk["options"] {
  return [
    {
      id: "accept",
      decision: "allow",
      label: ALLOW,
      result: { decision: "accept" },
    },
    {
      id: "accept-session",
      decision: "allow-session",
      label: ALLOW_SESSION,
      result: { decision: "acceptForSession" },
    },
    {
      id: "decline",
      decision: "deny",
      label: DENY,
      result: { decision: "decline" },
    },
    {
      id: "abort",
      decision: "cancel",
      label: { zh: "拒绝并停止本轮", en: "Deny and stop this turn" },
      result: { decision: "cancel" },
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

/**
 * What the person is asked for a Codex server request (codex-cli 0.171 `ServerRequest`), or
 * undefined for a protocol callback. A request kind this table does not know is still shown, with
 * allow / deny answered as `decision: accept | decline`.
 */
export function codexAsk(method: string, params: Json): CodexAsk | undefined {
  if (NOT_FOR_A_PERSON.has(method)) return undefined;
  const reason = str(params.reason);
  switch (method) {
    case "item/commandExecution/requestApproval":
      return {
        purpose: "approval",
        title: "Allow this command?",
        detail: join(reason, str(params.command), str(params.cwd) && `in ${str(params.cwd)}`),
        options: approvalOptions(),
      };
    case "item/fileChange/requestApproval":
      return {
        purpose: "approval",
        title: "Allow these file changes?",
        detail: join(
          reason,
          str(params.grantRoot) && `write access under ${str(params.grantRoot)}`,
        ),
        options: approvalOptions(),
      };
    case "item/permissions/requestApproval": {
      // grant exactly what was asked (its non-null parts), for the turn or the session
      const asked = obj(params.permissions) ?? {};
      const granted = Object.fromEntries(Object.entries(asked).filter(([, v]) => v != null));
      return {
        purpose: "approval",
        title: "Allow these extra permissions?",
        detail: join(reason, summarize(granted, 4000), str(params.cwd) && `in ${str(params.cwd)}`),
        options: [
          {
            id: "grant-turn",
            decision: "allow" as const,
            label: ALLOW,
            result: { permissions: granted, scope: "turn" },
          },
          {
            id: "grant-session",
            decision: "allow-session" as const,
            label: ALLOW_SESSION,
            result: { permissions: granted, scope: "session" },
          },
          {
            id: "deny",
            decision: "deny" as const,
            label: DENY,
            result: { permissions: {}, scope: "turn" },
          },
        ],
      };
    }
    case "execCommandApproval":
    case "applyPatchApproval":
      return {
        purpose: "approval",
        title:
          method === "execCommandApproval" ? "Allow this command?" : "Allow these file changes?",
        detail: join(
          reason,
          Array.isArray(params.command) ? params.command.join(" ") : undefined,
          params.fileChanges !== undefined
            ? Object.keys(obj(params.fileChanges) ?? {}).join("\n")
            : undefined,
        ),
        options: [
          {
            id: "accept",
            decision: "allow" as const,
            label: ALLOW,
            result: { decision: "approved" },
          },
          {
            id: "accept-session",
            decision: "allow-session" as const,
            label: ALLOW_SESSION,
            result: { decision: "approved_for_session" },
          },
          {
            id: "decline",
            decision: "deny" as const,
            label: DENY,
            result: { decision: { denied: { rejection: "The person denied this request." } } },
          },
          {
            id: "abort",
            decision: "cancel",
            label: { zh: "拒绝并停止本轮", en: "Deny and stop this turn" },
            result: { decision: "abort" },
          },
        ],
      };
    case "item/tool/requestUserInput": {
      // buttons answer one question with options; the others stay unanswered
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
    case "mcpServer/elicitation/request": {
      const url = params.mode === "url" ? str(params.url) : undefined;
      return {
        title: `${str(params.serverName) ?? "An MCP server"} asks for input`,
        detail: join(str(params.message), url),
        options: [
          // a form cannot be filled with buttons: only a URL step can be confirmed as done
          ...(url !== undefined
            ? [
                {
                  id: "accept",
                  decision: "allow" as const,
                  label: { zh: "已完成", en: "Done" },
                  result: { action: "accept", content: null, _meta: null },
                },
              ]
            : []),
          {
            id: "decline",
            decision: "deny" as const,
            label: DENY,
            result: { action: "decline", content: null, _meta: null },
          },
          {
            id: "cancel",
            decision: "cancel" as const,
            label: { zh: "取消", en: "Cancel" },
            result: { action: "cancel", content: null, _meta: null },
          },
        ],
      };
    }
    default:
      return {
        title: `Codex asks: ${method}`,
        detail: summarize(params, 4000),
        options: [
          {
            id: "accept",
            decision: "allow" as const,
            label: ALLOW,
            result: { decision: "accept" },
          },
          {
            id: "decline",
            decision: "deny" as const,
            label: DENY,
            result: { decision: "decline" },
          },
        ],
      };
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
