import { isAgentKind as isKind } from "../daemon/protocol.js";
// The device events of the `agents` host service (`ctx.deviceAccess.onServiceEvent`): each body
// the daemon wrote (daemon/events.ts) is routed here on whichever replica takes the delivery.
//
// - `{ conversationId, events | state | delta }`: mirrored into the external conversation, but
//   only one this plugin started for the event's own org, person and device (the device is the
//   person's machine, not trusted to name someone else's conversation); events go to
//   `appendExternal`, the state to `setExternalState`, partial text to `streamExternalText`. A
//   body the daemon sends again after a crash carries the same `epoch` and `id` and is dropped:
//   the last (epoch, id) mirrored is kept on the conversation's row. Ids only grow within one
//   daemon epoch and are delivered in order; a body of another epoch (the daemon's state
//   directory is new, or its cursor could not be read) is always mirrored.
// - `{ detect }` / `{ usage }`: a background probe's result, stored as the device's cache.

import type {
  ConversationsCtx,
  ExternalConversationState,
  LocalizedName,
  Logger,
} from "@capybara-hq/plugin-sdk";
import type { AgentDetection, ChoiceOption, UsageReport, UsageWindow } from "../daemon/protocol.js";
import type { Store } from "./store.js";

/** Maximum delay at receipt. Stored inventory does not age out. */
export const DETECT_MAX_DELAY_MS = 60_000;

export const DETECT_CLOCK_LEAD_MS = 5_000;

// The daemon timestamps every tool at probe start on the device clock. Use
// the oldest observation in the batch. Allow small positive clock drift, but
// reject impossible dates before comparing batches.
export function detectionTime(agents: AgentDetection[], receivedAt: number): number | undefined {
  if (!agents.length) return undefined;
  const times = agents.map((d) => Date.parse(d.checkedAt ?? ""));
  if (times.some((t) => !Number.isFinite(t) || t > receivedAt + DETECT_CLOCK_LEAD_MS))
    return undefined;
  return Math.min(...times);
}

// capybara:allow-module-state read-only list of the external conversation states, never written
const STATES: readonly string[] = ["running", "waiting", "idle", "ended"];

/** One service event as the kernel delivers it. */
export interface ServiceEvent {
  orgId: string;
  deviceId: string;
  accountId: string;
  body: Uint8Array;
  seq: number;
}

export interface MirrorDeps {
  store: Store;
  conversations: Pick<
    ConversationsCtx,
    "appendExternal" | "setExternalState" | "streamExternalText"
  >;
  log: Logger;
}

const DEC = new TextDecoder();

const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const text = (x: unknown, max: number): string | undefined =>
  typeof x === "string" ? [...x].slice(0, max).join("") : undefined;

function choices(x: unknown, max: number, models = false): ChoiceOption[] {
  if (!Array.isArray(x)) return [];
  const out: ChoiceOption[] = [];
  for (const o of x.slice(0, max)) {
    if (!record(o)) continue;
    const id = text(o.id, 200);
    if (id === undefined || id === "") continue;
    const choice: ChoiceOption = { id, label: text(o.label, 200) || id };
    if (models && o.efforts !== undefined)
      choice.efforts = Array.isArray(o.efforts)
        ? o.efforts
            .slice(0, 50)
            .filter((e): e is string => typeof e === "string" && e.length > 0 && e.length <= 200)
        : [];
    out.push(choice);
  }
  return out;
}

/** The agents of a device's `detect` body, kept to known kinds and bounded fields. */
export function parseDetections(x: unknown): AgentDetection[] | null {
  if (!Array.isArray(x)) return null;
  const out: AgentDetection[] = [];
  for (const a of x) {
    if (!record(a) || !isKind(a.kind) || out.some((o) => o.kind === a.kind)) continue;
    const testedUpTo = text(a.testedUpTo, 64);
    const { versionStatus, unavailable, checkedAt, executablePath, installSource } = a;
    const version = text(a.version, 64);
    const reason = text(a.reason, 1000);
    out.push({
      kind: a.kind,
      ...(testedUpTo && { testedUpTo }),
      ...(typeof checkedAt === "string" &&
        checkedAt.length === 24 &&
        Number.isFinite(Date.parse(checkedAt)) &&
        new Date(checkedAt).toISOString() === checkedAt && { checkedAt }),
      ...(typeof executablePath === "string" &&
        executablePath.length <= 4096 &&
        executablePath.startsWith("/") &&
        !executablePath.includes("\0") && { executablePath }),
      ...((installSource === "homebrew" ||
        installSource === "npm" ||
        installSource === "asdf" ||
        installSource === "official" ||
        installSource === "unknown") && { installSource }),
      ...((versionStatus === "verified" ||
        versionStatus === "unverified" ||
        versionStatus === "newer" ||
        versionStatus === "unknown") && { versionStatus }),
      ...((unavailable === "legacy" ||
        unavailable === "identity" ||
        unavailable === "handshake") && { unavailable }),
      installed: a.installed === true,
      ...(version !== undefined && { version }),
      minVersion: text(a.minVersion, 64) ?? "",
      outdated: a.outdated === true,
      loggedIn: typeof a.loggedIn === "boolean" ? a.loggedIn : null,
      ...(reason !== undefined && reason !== "" && { reason }),
      models: choices(a.models, 200, true),
      efforts: Array.isArray(a.efforts)
        ? a.efforts
            .filter((e): e is string => typeof e === "string" && e !== "")
            .slice(0, 50)
            .map((e) => text(e, 200) as string)
        : [],
      modes: choices(a.modes, 50),
    });
  }
  return out;
}

/** A device's `usage` report, bounded; null when it is not one. */
export function parseUsageReport(x: unknown): UsageReport | null {
  if (!record(x)) return null;
  if (x.unsupported === true)
    return { unsupported: true, reason: text(x.reason, 1000) ?? "No usage report." };
  if (!Array.isArray(x.windows)) return null;
  const windows: UsageWindow[] = [];
  for (const w of x.windows.slice(0, 20)) {
    if (!record(w) || typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent))
      continue;
    const id = text(w.id, 64);
    if (id === undefined || id === "") continue;
    windows.push({
      id,
      label: text(w.label, 200) || id,
      usedPercent: Math.min(100, Math.max(0, w.usedPercent)),
      resetsAt: typeof w.resetsAt === "string" ? (text(w.resetsAt, 64) as string) : null,
    });
  }
  const plan = text(x.plan, 200);
  // the login email: shown only on the person's own page, never in a conversation or a hint
  const account = text(x.account, 320);
  return {
    windows,
    ...(plan !== undefined && { plan }),
    ...(account !== undefined && { account }),
  };
}

/**
 * The short remaining-usage hint of a report for the new conversation page ("每周剩 8%"): the
 * window with the least left. Null when the agent reports no windows. Never names the account.
 */
export function usageHint(report: UsageReport): LocalizedName | null {
  if ("unsupported" in report || report.windows.length === 0) return null;
  let tightest = report.windows[0] as UsageWindow;
  for (const w of report.windows) if (w.usedPercent > tightest.usedPercent) tightest = w;
  const left = Math.max(0, Math.min(100, Math.round(100 - tightest.usedPercent)));
  switch (tightest.id) {
    case "5h":
      return { zh: `5 小时内剩 ${left}%`, en: `${left}% left for 5 hours` };
    case "weekly":
      return { zh: `每周剩 ${left}%`, en: `${left}% left this week` };
    default:
      return { zh: `${tightest.label}剩 ${left}%`, en: `${left}% left (${tightest.label})` };
  }
}

/** A refusal of `ctx.conversations` that a redelivery cannot fix (the event is dropped). */
const isCtxRefusal = (e: unknown): boolean =>
  record(e) && (e as { name?: unknown }).name === "CtxReadError";

async function handleUsageEvent(
  store: Store,
  log: Logger,
  owner: { orgId: string; accountId: string },
  deviceId: string,
  u: unknown,
  where: { orgId: string; deviceId: string; seq: number },
): Promise<void> {
  const kind = record(u) && isKind(u.kind) ? u.kind : undefined;
  const report = kind === undefined ? null : parseUsageReport((u as { report?: unknown }).report);
  if (
    !record(u) ||
    typeof u.inventoryAt !== "string" ||
    typeof u.startedAt !== "string" ||
    kind === undefined ||
    report === null
  ) {
    log.warn("local-agents: a malformed usage report was dropped", where);
    return;
  }
  await store.saveUsage(owner, deviceId, kind, report, usageHint(report), {
    inventoryAt: u.inventoryAt,
    startedAt: u.startedAt,
  });
}

async function handleDeltaEvent(
  conversations: MirrorDeps["conversations"],
  log: Logger,
  orgId: string,
  conversationId: string,
  d: unknown,
  where: { orgId: string; deviceId: string; seq: number },
): Promise<void> {
  if (!record(d) || typeof d.messageId !== "string" || typeof d.text !== "string") return;
  try {
    await conversations.streamExternalText({
      orgId,
      conversationId,
      messageId: d.messageId,
      text: d.text,
    });
  } catch {
    // The final message arrives separately. Keep draft text and broker errors out of logs.
    log.warn("local-agents: partial text not streamed", where);
  }
}

async function mirrorConversationFrame(
  deps: MirrorDeps,
  e: ServiceEvent,
  conversationId: string,
  body: Record<string, unknown>,
  where: { orgId: string; deviceId: string; seq: number },
): Promise<void> {
  const { store, conversations, log } = deps;
  const row = await store.conversation(e.orgId, conversationId);
  // only a conversation of this org that this person started on this very device
  if (row === undefined || row.accountId !== e.accountId || row.deviceId !== e.deviceId) {
    log.warn(
      "local-agents: a device event for a conversation the device does not hold was dropped",
      { ...where, conversationId },
    );
    return;
  }
  if ("delta" in body) {
    await handleDeltaEvent(conversations, log, e.orgId, conversationId, body.delta, where);
    return;
  }
  const id =
    typeof body.id === "number" && Number.isSafeInteger(body.id) && body.id > 0
      ? body.id
      : undefined;
  // a daemon from before epochs, or a body without one, counts as the empty epoch
  const epoch = typeof body.epoch === "string" ? body.epoch : "";
  if (
    id !== undefined &&
    row.lastFrameId !== null &&
    (row.frameEpoch ?? "") === epoch &&
    id <= row.lastFrameId
  ) {
    log.info("local-agents: a device event mirrored before was dropped", {
      ...where,
      conversationId,
      epoch,
      id,
    });
    return;
  }
  try {
    if (Array.isArray(body.events)) {
      await conversations.appendExternal({ orgId: e.orgId, conversationId, events: body.events });
    } else if (typeof body.state === "string" && STATES.includes(body.state)) {
      await conversations.setExternalState({
        orgId: e.orgId,
        conversationId,
        state: body.state as ExternalConversationState,
      });
    } else {
      log.warn("local-agents: a device event with nothing to mirror was dropped", {
        ...where,
        conversationId,
      });
    }
  } catch (err) {
    // refused for good (the conversation is gone, or the events break a limit): redelivering
    // it would be refused again
    if (!isCtxRefusal(err)) throw err;
    log.warn("local-agents: the kernel refused a mirrored device event", {
      ...where,
      conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  if (id !== undefined) await store.advanceFrame(e.orgId, conversationId, epoch, id);
}

async function processServiceEvent(deps: MirrorDeps, e: ServiceEvent): Promise<void> {
  const { store, log } = deps;
  const where = { orgId: e.orgId, deviceId: e.deviceId, seq: e.seq };
  let body: unknown;
  try {
    body = JSON.parse(DEC.decode(e.body));
  } catch {
    log.warn("local-agents: a device event that is not JSON was dropped", where);
    return;
  }
  if (!record(body)) {
    log.warn("local-agents: a device event that is not an object was dropped", where);
    return;
  }
  const owner = { orgId: e.orgId, accountId: e.accountId };
  if ("detect" in body) {
    const agents = parseDetections(body.detect);
    if (agents === null) log.warn("local-agents: a malformed detect report was dropped", where);
    else await store.saveDetect(owner, e.deviceId, agents, DETECT_MAX_DELAY_MS);
    return;
  }
  if ("usage" in body) {
    await handleUsageEvent(store, log, owner, e.deviceId, body.usage, where);
    return;
  }
  const conversationId = body.conversationId;
  if (typeof conversationId !== "string" || conversationId === "") {
    log.warn("local-agents: a device event without a conversation was dropped", where);
    return;
  }
  await mirrorConversationFrame(deps, e, conversationId, body, where);
}

/** The handler of the `agents` service's device events. */
export function createMirror(deps: MirrorDeps): (e: ServiceEvent) => Promise<void> {
  return (e) => processServiceEvent(deps, e);
}
