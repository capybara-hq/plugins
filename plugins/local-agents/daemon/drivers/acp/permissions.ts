// ACP permission request option filtering and request routing.

import { type AnswerDecision, EXTERNAL_EVENT_LIMITS } from "@capybara-hq/plugin-sdk";
import type { OptionRules } from "../../agents/types.js";
import { type DriverEvent, OPEN_REQUESTS_MAX } from "../../protocol.js";
import { acpPurpose, permissionLabel } from "../acp-requests.js";
import { type Json, list, obj, str } from "../acp-settings.js";
import { type JsonRpcPeer, olderThan, summarize } from "../process.js";
import { type OpenRequest, toolContentText } from "./protocol.js";

export type RequestEvent = Extract<DriverEvent, { type: "request" }>;

export type PermissionNoticeCode =
  | "no_usable_options"
  | "approval_in_full_access"
  | "mode_change_required";

export type FilteredPermissionOptions =
  | { ok: false; notice?: "no_usable_options" | "mode_change_required" }
  | {
      ok: true;
      call: Json;
      options: Map<string, string>;
      shown: RequestEvent["options"];
      verifiedQuestion: boolean;
    };

export interface PermissionRequestHost {
  rules: OptionRules;
  version: string | undefined;
  isFullAccess: () => boolean;
  cwd: string | undefined;
  requests: Map<string, OpenRequest>;
  isCurrentEpoch: (epoch: number) => boolean;
  canAcceptPermission: (peer: JsonRpcPeer, sessionId: unknown) => boolean;
  flushMessage: () => void;
  stopForOutputLimit: (error: string) => void;
  permissionNotice: (code: PermissionNoticeCode) => void;
  nextRequestId: () => string;
  pushRequest: (event: RequestEvent) => void;
}

function isSessionScopedAllowed(
  raw: string,
  rules: OptionRules,
  version: string | undefined,
): boolean {
  if (!version || !rules.session) return false;
  return rules.session.some(
    (r) =>
      r.optionId === raw && !olderThan(version, r.minVersion) && !olderThan(r.maxVersion, version),
  );
}

function classifyOptionDecision(
  option: Json,
  raw: string,
  call: Json,
  rules: OptionRules,
  version: string | undefined,
  questions: boolean,
): AnswerDecision | undefined {
  if (questions && rules.question?.(call, option)) return "choice";
  if (option.kind === "allow_once") return "allow";
  if (option.kind === "reject_once") return "deny";
  if (isSessionScopedAllowed(raw, rules, version)) {
    if (option.kind === "allow_always") return "allow-session";
    if (option.kind === "reject_always") return "deny";
  }
  return undefined;
}

function filterPermissionOptions(
  params: Json,
  rules: OptionRules,
  version: string | undefined,
): FilteredPermissionOptions {
  const options = new Map<string, string>();
  const shown: RequestEvent["options"] = [];
  const call = obj(params.toolCall) ?? {};
  const seen = new Set<string>();

  let filteredModeChange = false;
  const offered = list(params.options);
  const questions = rules.questionSet?.(call, offered) ?? true;
  for (const o of offered) {
    const raw = str(o.optionId);
    if (!raw || raw.length > 256 || seen.has(raw)) {
      return { ok: false, notice: "no_usable_options" };
    }
    seen.add(raw);
    const modeChange = Boolean(
      rules.modeChanging?.includes(raw) || rules.modeChangingPattern?.test(raw),
    );
    if (modeChange) filteredModeChange = true;
    const persistent = Boolean(rules.dropped?.includes(raw) || rules.persistentPattern?.test(raw));
    const decision =
      !modeChange && !persistent
        ? classifyOptionDecision(o, raw, call, rules, version, questions)
        : undefined;
    if (!decision) continue;
    const ours = `o${options.size + 1}`;
    options.set(ours, raw);
    const name = (str(o.name) || raw).slice(0, 200);
    shown.push({ id: ours, decision, label: permissionLabel(call.kind, decision, o.kind, name) });
  }
  if (!shown.length && rules.modeChangeNotice) {
    return filteredModeChange ? { ok: false, notice: "mode_change_required" } : { ok: false };
  }
  if (!shown.length || shown.length > EXTERNAL_EVENT_LIMITS.options) {
    return { ok: false, notice: "no_usable_options" };
  }
  return {
    ok: true,
    call,
    options,
    shown,
    verifiedQuestion: rules.questionSet !== undefined && questions,
  };
}

function buildPermissionRequestEvent(
  requestId: string,
  call: Json,
  rawOptions: unknown,
  verifiedQuestion: boolean,
  shown: RequestEvent["options"],
  cwd: string | undefined,
): RequestEvent {
  const command = str(obj(call.rawInput)?.command)?.slice(0, 4000);
  return {
    type: "request",
    purpose: acpPurpose(call, rawOptions, verifiedQuestion, shown),
    requestId,
    ...(command && { command }),
    ...(cwd !== undefined && { cwd }),
    title: str(call.title)?.slice(0, 200) ?? "Allow this action?",
    detail: summarize(call.rawInput, 4000) || toolContentText(call.content).slice(0, 4000),
    options: shown,
  };
}

export function handlePermissionRequest(
  peer: JsonRpcPeer,
  id: number | string,
  method: string,
  params: Json,
  epoch: number,
  host: PermissionRequestHost,
): void {
  if (method !== "session/request_permission" || !host.isCurrentEpoch(epoch)) {
    peer.respondError(id, -32601, `Capybara does not handle ${method}.`);
    return;
  }
  const cancel = () => peer.respond(id, { outcome: { outcome: "cancelled" } });
  if (!host.canAcceptPermission(peer, params.sessionId)) {
    cancel();
    return;
  }
  host.flushMessage();
  if (!host.isCurrentEpoch(epoch)) return;
  if (host.requests.size >= OPEN_REQUESTS_MAX) {
    cancel();
    host.stopForOutputLimit("Too many open permission requests.");
    return;
  }
  const filtered = filterPermissionOptions(params, host.rules, host.version);
  if (!filtered.ok) {
    if (filtered.notice) host.permissionNotice(filtered.notice);
    cancel();
    return;
  }
  if (host.isFullAccess() && filtered.shown.some((o) => o.decision !== "choice")) {
    host.permissionNotice("approval_in_full_access");
  }
  const requestId = host.nextRequestId();
  host.requests.set(requestId, { rpcId: id, peer, options: filtered.options });
  host.pushRequest(
    buildPermissionRequestEvent(
      requestId,
      filtered.call,
      params.options,
      filtered.verifiedQuestion,
      filtered.shown,
      host.cwd,
    ),
  );
}
