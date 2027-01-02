// ACP permission request option filtering, exact review capture, and request routing.

import {
  type AnswerDecision,
  EXTERNAL_EVENT_LIMITS,
  type ExternalRequestCloseReason,
} from "@capybara-hq/plugin-sdk";
import type { OptionRules } from "../../agents/types.js";
import { type DriverEvent, OPEN_REQUESTS_MAX } from "../../protocol.js";
import { acpPurpose, permissionLabel } from "../acp-requests.js";
import { type Json, list, obj, str } from "../acp-settings.js";
import { clipUtf16, createLiveApproval } from "../approval-review.js";
import { type JsonRpcPeer, olderThan, summarize } from "../process.js";
import { type OpenRequest, toolContentText } from "./protocol.js";
import { buildAcpOptionCandidates, captureAcpApproval } from "./review.js";

export type RequestEvent = Extract<DriverEvent, { type: "request" }>;

export type PermissionNoticeCode =
  | "approval_unavailable"
  | "approval_in_full_access"
  | "mode_change_required";

export type FilteredPermissionOptions =
  | { ok: false; notice: "approval_unavailable" | "mode_change_required" }
  | {
      ok: true;
      call: Json;
      options: Map<string, string>;
      rawKinds: Map<string, string | undefined>;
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
  pushRequestClosed?: (requestId: string, reason: ExternalRequestCloseReason) => void;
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
  const rawKinds = new Map<string, string | undefined>();
  const shown: RequestEvent["options"] = [];
  const call = obj(params.toolCall) ?? {};
  const seen = new Set<string>();

  let filteredModeChange = false;
  const offered = list(params.options);
  const questions = rules.questionSet?.(call, offered) ?? true;
  for (const o of offered) {
    const raw = str(o.optionId);
    if (!raw || raw.length > 256 || seen.has(raw)) {
      return { ok: false, notice: "approval_unavailable" };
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
    rawKinds.set(ours, str(o.kind));
    const name = clipUtf16(str(o.name) || raw, EXTERNAL_EVENT_LIMITS.titleChars);
    shown.push({ id: ours, decision, label: permissionLabel(call.kind, decision, o.kind, name) });
  }
  if (!shown.length && rules.modeChangeNotice && filteredModeChange) {
    return { ok: false, notice: "mode_change_required" };
  }
  if (!shown.length || shown.length > EXTERNAL_EVENT_LIMITS.options) {
    return { ok: false, notice: "approval_unavailable" };
  }
  return {
    ok: true,
    call,
    options,
    rawKinds,
    shown,
    verifiedQuestion: rules.questionSet !== undefined && questions,
  };
}

function closeSameRpcId(host: PermissionRequestHost, peer: JsonRpcPeer, id: number | string): void {
  const superseded: string[] = [];
  for (const [k, existing] of host.requests) {
    if (existing.identity.nativeRequestId === id && existing.identity.peer === peer) {
      host.requests.delete(k);
      superseded.push(k);
    }
  }
  for (const oldId of superseded) {
    host.pushRequestClosed?.(oldId, "superseded");
  }
}

function registerAcpRequest(args: {
  host: PermissionRequestHost;
  peer: JsonRpcPeer;
  rpcId: number | string;
  epoch: number;
  sessionId: string | undefined;
  requestId: string;
  options: readonly { id: string; decision: AnswerDecision; rawOptionId: string }[];
  review: OpenRequest["review"];
}): OpenRequest {
  const wireByOption = new Map<string, string>(args.options.map((o) => [o.id, o.rawOptionId]));
  const boundPeer = args.peer;
  const boundRpcId = args.rpcId;
  const entry = createLiveApproval({
    requestId: args.requestId,
    identity: {
      peer: boundPeer,
      epoch: args.epoch,
      nativeRequestId: boundRpcId,
      ...(args.sessionId !== undefined && { nativeThreadId: args.sessionId }),
    },
    options: args.options,
    review: args.review,
    deliver: (optId) => {
      const wire = wireByOption.get(optId);
      if (wire !== undefined) {
        boundPeer.respond(boundRpcId, { outcome: { outcome: "selected", optionId: wire } });
      }
    },
    cancel: () => {
      boundPeer.respond(boundRpcId, { outcome: { outcome: "cancelled" } });
    },
  });
  args.host.requests.set(args.requestId, entry);
  return entry;
}

export function handlePermissionRequest(
  peer: JsonRpcPeer,
  id: number | string,
  method: string,
  params: Json,
  epoch: number,
  host: PermissionRequestHost,
): void {
  if (!host.isCurrentEpoch(epoch)) {
    peer.respondError(id, -32601, `Capybara does not handle ${method}.`);
    return;
  }
  closeSameRpcId(host, peer, id);
  if (method !== "session/request_permission") {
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
    host.permissionNotice(filtered.notice);
    cancel();
    return;
  }
  const purpose = acpPurpose(
    filtered.call,
    params.options,
    filtered.verifiedQuestion,
    filtered.shown,
  );
  const title = clipUtf16(
    str(filtered.call.title) ?? "Allow this action?",
    EXTERNAL_EVENT_LIMITS.titleChars,
  );
  const sessionId = str(params.sessionId);
  const isQuestion = purpose === "question" || filtered.shown.every((o) => o.decision === "choice");

  if (isQuestion) {
    const requestId = host.nextRequestId();
    registerAcpRequest({
      host,
      peer,
      rpcId: id,
      epoch,
      sessionId,
      requestId,
      options: filtered.shown.map((o) => ({
        id: o.id,
        decision: o.decision,
        rawOptionId: filtered.options.get(o.id) ?? o.id,
      })),
      review: undefined,
    });
    host.pushRequest({
      type: "request",
      purpose,
      requestId,
      ...(host.cwd !== undefined && { cwd: host.cwd }),
      title,
      detail:
        summarize(filtered.call.rawInput, 4000) ||
        toolContentText(filtered.call.content).slice(0, 4000),
      options: filtered.shown,
    });
    return;
  }

  const candidates = buildAcpOptionCandidates(filtered.shown, filtered.options, filtered.rawKinds);
  const captured = captureAcpApproval({
    rawParams: params,
    rawCall: filtered.call,
    title,
    purpose,
    options: candidates,
    launchCwd: host.cwd,
  });
  if (captured.kind === "unavailable") {
    host.permissionNotice("approval_unavailable");
    cancel();
    return;
  }
  if (host.isFullAccess() && captured.options.some((o) => o.decision !== "choice")) {
    host.permissionNotice("approval_in_full_access");
  }
  const requestId = host.nextRequestId();
  const entry = registerAcpRequest({
    host,
    peer,
    rpcId: id,
    epoch,
    sessionId,
    requestId,
    options: captured.options,
    review: captured.review,
  });
  const command = str(obj(filtered.call.rawInput)?.command);
  host.pushRequest({
    type: "request",
    purpose,
    requestId,
    ...(command !== undefined && { command }),
    ...(host.cwd !== undefined && { cwd: host.cwd }),
    title,
    options: captured.options.map(({ id: oid, decision, label }) => ({ id: oid, decision, label })),
    ...(entry.review !== undefined && { review: entry.review }),
  });
}
