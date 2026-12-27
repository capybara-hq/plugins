import { effortsFor } from "./efforts.js";
// The `conversation-target@1` provider (local agents spec, calls 6, 7, 11, 12): the agents a
// person added on their personal devices as targets of the new conversation page, and the calls
// the kernel owes an external conversation, each relayed to the device's `agents` host service
// with the kernel's person handle and the conversation's device.
//
// `targets()` never waits for a probe or a service start: it lists what the cache holds
// (device_state, agent_usage) and, when the detect result is older than a minute or an agent's
// usage older than ten, starts a background probe whose result comes back as a device event
// (mirror.ts), waiting for that work at most a short bounded time (refresh.ts). Readiness is
// false with a reason (kept on the device's row for the plugin page) when the agent is not
// installed, too old, not logged in or the service cannot be reached (consent missing), and null
// while the device is offline or nothing was detected yet.
//
// The conversation's state has one writer, the daemon: the plugin writes a failed turn (and the
// state `idle`) only when the call never reached the daemon (no such agent or conversation, the
// device offline or refused) or the daemon refused it without reporting it. Every call keeps
// within its budget (START_BUDGET_MS when it may start the service, CALL_BUDGET_MS otherwise) and
// stops at the kernel's abort; a call that runs out of time throws, and the kernel retries it (every daemon call is idempotent: by message id, by request, by
// conversation).

import type {
  ConversationsCtx,
  ConversationTarget,
  ConversationTargetCall,
  ConversationTargetInfo,
  ConversationTargetResult,
  DeviceAccessCtx,
  DeviceServiceSpec,
  ExternalTurnFailureCode,
  LocalizedName,
  Logger,
  PersonalDeviceView,
  TargetDeviceOptions,
  TargetOption,
} from "@capybara-hq/plugin-sdk";
import {
  EXTERNAL_TURN_FAILURE_CODES,
  localAgentModePolicy,
  localAgentSpecs,
  parseConversationTargetResult,
} from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind, AgentReply, AgentRequest } from "../daemon/protocol.js";
import { COPY, MODE_LABELS } from "./client/copy.js";
import {
  bounded,
  CALL_BUDGET_MS,
  daemonRequest,
  isRestarting,
  REFUSAL_TEXT,
  refusalOf,
  restarting,
  SHORT_TIMEOUT_MS,
  START_BUDGET_MS,
} from "./device-link.js";
import { createRefresher } from "./refresh.js";
import type {
  AddedAgent,
  Blocked,
  ConversationOptions,
  ConversationRow,
  DeviceState,
  Store,
} from "./store.js";

export const OFFLINE_TEXT = "The device is offline.";

/** The title of the notice an answer the device could not be reached with leaves. */
export const ANSWER_NOT_DELIVERED_TITLE = "Your answer did not reach the agent";

/** The targets in the order the page lists them, with their labels. */
// capybara:allow-module-state read-only list of the targets, never written
export const AGENT_TARGETS: readonly { kind: AgentKind; label: LocalizedName }[] = [
  { kind: "claude", label: { zh: "Claude Code", en: "Claude Code" } },
  { kind: "codex", label: { zh: "Codex", en: "Codex" } },
  { kind: "agy", label: { zh: "Antigravity", en: "Antigravity" } },
  { kind: "copilot", label: { zh: "GitHub Copilot CLI", en: "GitHub Copilot CLI" } },
  { kind: "qwen", label: { zh: "Qwen Code", en: "Qwen Code" } },
  { kind: "kimi", label: { zh: "Kimi Code CLI", en: "Kimi Code CLI" } },
];

function capabilities(kind: AgentKind): LocalizedName {
  const notes: LocalizedName[] = [COPY.confirmation];
  if (
    localAgentSpecs()
      .find((s) => s.kind === kind)
      ?.modes.some((m) => m.tier === "auto")
  )
    notes.push(COPY.risk);
  if (kind === "copilot") notes.push(COPY.policy);
  return { zh: notes.map((n) => n.zh).join(""), en: notes.map((n) => n.en).join(" ") };
}

export const labelOf = (kind: AgentKind): string =>
  AGENT_TARGETS.find((t) => t.kind === kind)?.label.en ?? kind;

export const isKind = (x: string): x is AgentKind => AGENT_TARGETS.some((t) => t.kind === x);

const isNotRunning = (e: unknown): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { name?: unknown }).name === "DeviceAccessError" &&
  (e as { code?: unknown }).code === "not_running";

export interface TargetDeps {
  store: Store;
  deviceAccess: Pick<DeviceAccessCtx, "personalDevices" | "ensureHostService" | "hostRequest">;
  conversations: Pick<ConversationsCtx, "appendExternal" | "setExternalState">;
  /** The host service spec (`serviceSpecLoader()`). */
  spec: () => Promise<DeviceServiceSpec>;
  log: Logger;
  now?: () => Date;
  /** How long a passive read waits for background work (refresh.ts), shorter in tests. */
  backgroundWaitMs?: number;
}

/** The time a call has left, and its abort. */
interface Budget {
  signal: AbortSignal;
  left(): number;
}

const budgetOf = (a: { signal: AbortSignal }, ms = CALL_BUDGET_MS): Budget => {
  const end = Date.now() + ms;
  return { signal: a.signal, left: () => Math.max(1, end - Date.now()) };
};

const option = (o: { id: string; label: string }): TargetOption => ({
  id: o.id,
  label: { zh: o.label, en: o.label },
});

/** An absent report leaves the saved choice intact. An empty reported list rules it out. */
export function defaultModelUnavailable(
  added: AddedAgent,
  detect: AgentDetection | undefined,
): boolean {
  return (
    added.defaults.model !== undefined &&
    detect !== undefined &&
    !detect.models.some((m) => m.id === added.defaults.model)
  );
}

/** Whether the agent is ready on an online, reachable device, from its detect result. */
export function readiness(d: AgentDetection | undefined): boolean | null {
  if (d === undefined) return null;
  if (!d.installed || d.outdated || d.loggedIn === false) return false;
  return d.loggedIn === true ? true : null;
}

export function createTarget(deps: TargetDeps): ConversationTarget {
  const { store, deviceAccess, conversations, log } = deps;
  const now = deps.now ?? (() => new Date());

  const request = daemonRequest(deviceAccess);

  /** The person's device, or undefined when it is not one of their personal devices. */
  const deviceOf = async (a: ConversationTargetCall, deviceId: string, b: Budget) =>
    (
      await bounded(
        deviceAccess.personalDevices({ orgId: a.orgId, accountId: a.accountId }),
        b.left(),
        b.signal,
        "Listing your devices",
      )
    ).find((d) => d.deviceId === deviceId);

  /** One daemon request within the call's budget (and at most `cap`). */
  const ask = (
    a: ConversationTargetCall,
    deviceId: string,
    body: AgentRequest,
    b: Budget,
    cap = CALL_BUDGET_MS,
    ifRunning = false,
  ): Promise<AgentReply> => {
    b.signal.throwIfAborted();
    const ms = Math.min(cap, b.left());
    return bounded(
      request({ person: a.person, deviceId }, body, ms, ifRunning),
      ms,
      b.signal,
      "The local agents service",
    );
  };

  /**
   * Starts the service on the conversation's device, or finds it running. Returns a refusal code
   * or undefined once it runs. Transient errors throw so the kernel retries the call.
   */
  const reach = async (
    a: ConversationTargetCall,
    deviceId: string,
    b: Budget,
  ): Promise<string | undefined> => {
    const device = await deviceOf(a, deviceId, b);
    if (device === undefined) return "not_personal_device";
    if (!device.online) return "offline";
    try {
      await bounded(
        (async () =>
          deviceAccess.ensureHostService({ person: a.person, deviceId }, await deps.spec()))(),
        b.left(),
        b.signal,
        "Starting the local agents service",
      );
      return undefined;
    } catch (e) {
      if (isRestarting(e)) throw e;
      const refused = refusalOf(e);
      if (refused === null) throw e;
      return refused.code;
    }
  };

  /** Ends the turn as failed with a viewer-localized code. */
  const failTurn = async (
    a: { orgId: string; conversationId: string },
    code: ExternalTurnFailureCode,
  ) => {
    await conversations.appendExternal({
      orgId: a.orgId,
      conversationId: a.conversationId,
      events: [{ type: "external_turn", payload: { state: "failed", code } }],
    });
    // the turn event already carries the outcome: a lost state write must not make the kernel
    // retry the call (and append the failed turn again)
    await conversations
      .setExternalState({ orgId: a.orgId, conversationId: a.conversationId, state: "idle" })
      .catch((e: unknown) =>
        log.warn("local-agents: the state after a failed turn was not set", {
          orgId: a.orgId,
          conversationId: a.conversationId,
          err: e instanceof Error ? e.message : String(e),
        }),
      );
  };

  /**
   * A notice in the conversation for an answer the device refused to take (consent): an activity, never a failed turn (the agent's turn is not the answer's to end).
   */
  const answerNotDelivered = async (
    a: { orgId: string; conversationId: string; requestId: string },
    detail: string,
  ) => {
    await conversations.appendExternal({
      orgId: a.orgId,
      conversationId: a.conversationId,
      events: [
        {
          type: "external_activity",
          payload: {
            activityId: `answer-${a.requestId}`.slice(0, 128),
            title: ANSWER_NOT_DELIVERED_TITLE,
            detail,
            status: "failed",
          },
        },
      ],
    });
  };

  /** A daemon refusal it did not report itself becomes a failed turn; a reported one is logged. */
  const settle = async (
    a: { orgId: string; conversationId: string },
    op: string,
    reply: AgentReply,
  ): Promise<boolean> => {
    if (reply.ok) return true;
    const code =
      "failureCode" in reply &&
      reply.failureCode &&
      EXTERNAL_TURN_FAILURE_CODES.includes(reply.failureCode)
        ? reply.failureCode
        : op === "start"
          ? "start_failed"
          : "other";
    log.warn("local-agents: the device refused a call", {
      orgId: a.orgId,
      conversationId: a.conversationId,
      op,
      code,
    });
    if (reply.reported !== true) await failTurn(a, code);
    return false;
  };

  const deliverStart = async (
    a: ConversationTargetCall & { conversationId: string },
    row: ConversationRow,
    text: string,
    messageId: string,
    b: Budget,
  ) => {
    const blocked = await reach(a, row.deviceId, b);
    if (blocked !== undefined)
      return failTurn(a, blocked === "host_consent_missing" ? "policy" : "target_unavailable");
    // a start the daemon already took (its reply was lost) is taken as this message: the daemon
    // answers ok either way, and the row is marked started
    const reply = await ask(
      a,
      row.deviceId,
      {
        op: "start",
        conversationId: row.conversationId,
        kind: row.kind,
        cwd: row.options.cwd,
        ...(row.options.model !== undefined && { model: row.options.model }),
        ...(row.options.effort !== undefined && { effort: row.options.effort }),
        ...(row.options.mode !== undefined && { mode: row.options.mode }),
        text,
        messageId,
      },
      b,
      CALL_BUDGET_MS,
    );
    b.signal.throwIfAborted();
    if (await settle(a, "start", reply)) {
      await store.markStarted(a.orgId, row.conversationId);
    }
  };

  /**
   * The conversation's row for a later call: this person's, on the call's device; undefined (and
   * the turn failed) otherwise.
   */
  const ownRow = async (
    a: ConversationTargetCall & { conversationId: string; deviceId: string | null },
  ): Promise<ConversationRow | undefined> => {
    const row = await store.conversation(a.orgId, a.conversationId);
    if (row === undefined || row.accountId !== a.accountId || row.deviceId !== a.deviceId) {
      log.warn("local-agents: a call for a conversation this plugin does not hold", {
        orgId: a.orgId,
        conversationId: a.conversationId,
      });
      return undefined;
    }
    return row;
  };

  // ---- targets ----

  const refresher = createRefresher({
    store,
    deviceAccess,
    spec: deps.spec,
    log,
    now,
    ...(deps.backgroundWaitMs !== undefined && { waitMs: deps.backgroundWaitMs }),
  });

  const deviceOptions = (
    added: AddedAgent,
    device: PersonalDeviceView,
    state: DeviceState | undefined,
    blocked: Blocked | null,
  ): TargetDeviceOptions => {
    const d = state?.detect?.find((x) => x.kind === added.kind);
    const defaults = { ...added.defaults };
    if (defaultModelUnavailable(added, d)) delete defaults.model;
    if (d && defaults.effort && !effortsFor(d, defaults.model).includes(defaults.effort))
      delete defaults.effort;
    const modes = (d?.modes ?? []).slice(0, 50);
    if (!defaults.mode) {
      const { mode } = localAgentModePolicy(added.kind, "person");
      defaults.mode = mode;
      // A cold or incomplete detection cache must still offer the selected mode.
      if (!modes.some((m) => m.id === mode)) {
        if (modes.length === 50) modes.pop();
        modes.push({ id: mode, label: mode });
      }
    }
    // a machine whose owner refused host services keeps the agent from running
    const ready =
      !device.online || restarting(device)
        ? null
        : blocked !== null || device.hostServices !== true
          ? false
          : readiness(d);
    return {
      deviceId: device.deviceId,
      ready,
      models: (d?.models ?? []).slice(0, 200).map((m) => ({
        ...option(m),
        ...(m.efforts !== undefined && { efforts: m.efforts }),
      })),
      efforts: (d?.efforts ?? []).slice(0, 50),
      modes: modes.map((m) => ({
        id: m.id,
        label: MODE_LABELS[added.kind][m.id] ?? option(m).label,
        launch: { agent: added.kind, mode: localAgentModePolicy(added.kind, "person", m.id).mode },
      })),
      defaults,
    };
  };

  return {
    async targets(a) {
      const owner = { orgId: a.orgId, accountId: a.accountId };
      const added = await store.addedAgents(owner);
      if (added.length === 0) return [];
      const devices = new Map(
        (await deviceAccess.personalDevices(owner)).map((d) => [d.deviceId, d] as const),
      );
      // an agent added on a device that is no longer the person's is not listed
      const listed = added.filter((x) => x.showInPicker && devices.has(x.deviceId));
      const deviceIds = [...new Set(listed.map((x) => x.deviceId))];
      const [states, usage] = await Promise.all([
        store.deviceStates(owner, deviceIds),
        store.usage(owner, deviceIds),
      ]);
      const blockedBy = new Map<string, Blocked | null>();
      await Promise.all(
        deviceIds.map(async (id) => {
          const kinds = listed.filter((x) => x.deviceId === id).map((x) => x.kind);
          const state = states.find((s) => s.deviceId === id);
          blockedBy.set(
            id,
            (
              await refresher.refreshIfDue(
                a,
                devices.get(id) as PersonalDeviceView,
                state,
                kinds,
                usage,
              )
            ).blocked,
          );
        }),
      );
      const out: ConversationTargetInfo[] = [];
      for (const t of AGENT_TARGETS) {
        const on = listed.filter(
          (x) =>
            x.kind === t.kind &&
            states.find((s) => s.deviceId === x.deviceId)?.detect?.find((d) => d.kind === x.kind)
              ?.installed !== false,
        );
        if (on.length === 0) continue;
        out.push({
          key: t.kind,
          label: t.label,
          icon: t.kind,
          description: capabilities(t.kind),
          devices: on.map((x) =>
            deviceOptions(
              x,
              devices.get(x.deviceId) as PersonalDeviceView,
              states.find((s) => s.deviceId === x.deviceId),
              blockedBy.get(x.deviceId) ?? null,
            ),
          ),
        });
      }
      return out;
    },

    async start(a) {
      const b = budgetOf(a, START_BUDGET_MS);
      if (!isKind(a.targetKey)) return failTurn(a, "target_unavailable");
      if (a.deviceId === null) return failTurn(a, "target_unavailable");
      const owner = { orgId: a.orgId, accountId: a.accountId };
      const added = await store.addedAgent(owner, a.deviceId, a.targetKey);
      if (added === undefined) return failTurn(a, "target_unavailable");
      let model = a.model ?? added.defaults.model;
      let effort = a.effort ?? added.defaults.effort;
      if ((a.model == null && model !== undefined) || effort !== undefined) {
        const [state] = await store.deviceStates(owner, [a.deviceId]);
        const detected = state?.detect?.find((d) => d.kind === added.kind);
        if (a.model == null && defaultModelUnavailable(added, detected)) model = undefined;
        if (detected && effort !== undefined && !effortsFor(detected, model).includes(effort)) {
          if (a.effort != null) return failTurn(a, "target_unavailable");
          effort = undefined;
        }
      }
      const options: ConversationOptions = {
        cwd: a.project?.path ?? null,
        ...(model !== undefined && { model }),
        ...(effort !== undefined && { effort }),
        ...((a.mode ?? added.defaults.mode) !== undefined && {
          mode: a.mode ?? added.defaults.mode,
        }),
      };
      const row = await store.recordConversation({
        orgId: a.orgId,
        conversationId: a.conversationId,
        accountId: a.accountId,
        deviceId: a.deviceId,
        kind: a.targetKey,
        options,
      });
      if (row.accountId !== a.accountId || row.deviceId !== a.deviceId)
        throw new Error("The conversation is held for another person or device.");
      // a retried start the daemon already took
      if (row.started) return;
      await deliverStart(a, row, a.text, a.messageId, b);
    },

    async send(a): Promise<ConversationTargetResult> {
      const b = budgetOf(a, START_BUDGET_MS);
      const row = await ownRow(a);
      if (row === undefined) return failTurn(a, "resume_failed");
      // Retry an unconfirmed start. The daemon deduplicates by message ID and refuses
      // to replace a live tree with another launch.
      if (!row.started) return deliverStart(a, row, a.text, a.messageId, b);
      const blocked = await reach(a, row.deviceId, b);
      if (blocked !== undefined)
        return failTurn(a, blocked === "host_consent_missing" ? "policy" : "target_unavailable");
      const reply = await ask(
        a,
        row.deviceId,
        {
          op: "send",
          conversationId: row.conversationId,
          text: a.text,
          messageId: a.messageId,
          interrupt: a.interrupt,
        },
        b,
      );
      b.signal.throwIfAborted();
      if (!reply.ok && reply.code === "tree_gone")
        return parseConversationTargetResult({ code: reply.code });
      await settle(a, "send", reply);
    },

    /**
     * Answers go to the waiting agent. The daemon closes a
     * request nobody can answer any more (`external_request_closed`, so the kernel refuses later
     * answers); an answer that crossed that close is refused by the daemon and only logged. A
     * device that is offline throws, so the kernel delivers the answer again once it is back (the
     * agent still waits there); one that refuses the service leaves a notice.
     */
    async answer(a): Promise<ConversationTargetResult> {
      const b = budgetOf(a, START_BUDGET_MS);
      const row = await ownRow(a);
      if (row === undefined) return;
      const blocked = await reach(a, row.deviceId, b);
      if (blocked === "offline") throw new Error(OFFLINE_TEXT);
      if (blocked !== undefined) {
        log.warn("local-agents: an answer could not reach the device", {
          orgId: a.orgId,
          conversationId: a.conversationId,
          code: blocked,
        });
        return answerNotDelivered(a, REFUSAL_TEXT[blocked]?.en ?? "");
      }
      const reply = await ask(
        a,
        row.deviceId,
        {
          op: "answer",
          conversationId: row.conversationId,
          requestId: a.requestId,
          optionId: a.optionId,
        },
        b,
        CALL_BUDGET_MS,
      );
      b.signal.throwIfAborted();
      if (reply.ok) return;
      // a request closed meanwhile (its close is on its way to the kernel): nothing to do
      const fields = { orgId: a.orgId, conversationId: a.conversationId, error: reply.error };
      if (reply.code === "tree_gone") return parseConversationTargetResult({ code: reply.code });
      if (reply.code === "request_closed")
        log.info("local-agents: an answer came after its request was closed", fields);
      else {
        log.warn("local-agents: the device did not take an answer", fields);
        await answerNotDelivered(a, reply.error);
      }
    },

    async stop(a) {
      const b = budgetOf(a);
      const row = await ownRow(a);
      if (row === undefined) return;
      const device = await deviceOf(a, row.deviceId, b);
      // nothing runs on a device that is away or whose service is not running
      if (device === undefined || !device.online) return;
      try {
        const reply = await ask(
          a,
          row.deviceId,
          { op: "stop", conversationId: row.conversationId },
          b,
          SHORT_TIMEOUT_MS,
          true,
        );
        if (!reply.ok)
          log.warn("local-agents: the device refused a stop", {
            orgId: a.orgId,
            conversationId: a.conversationId,
            error: reply.error,
          });
      } catch (e) {
        if (!isNotRunning(e) && refusalOf(e) === null) throw e;
      }
    },

    /**
     * Removes the session (its transcript) from the device. A host service gets no
     * conversation-deleted notice from the kernel, so the deletion is owed (`pending_deletes`)
     * until the daemon confirms it: this call throws while the device is offline or does not
     * answer (the kernel delivers it again), and the next contact with the device (a page load,
     * the new conversation page) delivers what is still owed after the kernel's retries ended.
     * Handling it again is harmless: the owed row names the device after the conversation's own
     * row is gone, and the daemon's delete of an unknown session is ok.
     */
    async deleted(a) {
      const b = budgetOf(a, START_BUDGET_MS);
      const row = await store.conversation(a.orgId, a.conversationId);
      const owed =
        row !== undefined
          ? { accountId: row.accountId, deviceId: row.deviceId }
          : await store.pendingDelete(a.orgId, a.conversationId);
      // the device is told only when it is the call's own person's and device
      const ours =
        owed !== undefined && owed.accountId === a.accountId && owed.deviceId === a.deviceId;
      if (ours)
        await store.owePendingDelete(
          { orgId: a.orgId, accountId: owed.accountId },
          owed.deviceId,
          a.conversationId,
        );
      // the kernel's conversation id is authoritative: its row goes whoever holds it
      if (row !== undefined) {
        await store.removeConversation(a.orgId, a.conversationId);
      }
      if (!ours) return;
      const device = await deviceOf(a, owed.deviceId, b);
      if (device === undefined) {
        // no longer the person's device: nothing can reach its daemon any more
        await store.clearPendingDelete(a.orgId, a.conversationId);
        return;
      }
      if (!device.online)
        throw new Error(`${OFFLINE_TEXT} The conversation's session is removed once it is back.`);
      const blocked = await reach(a, owed.deviceId, b);
      if (blocked === "offline") throw new Error(OFFLINE_TEXT);
      if (blocked !== undefined) {
        // a refusal only the person can lift: kept owed for the next contact
        log.warn("local-agents: a deletion stays owed until the device can be reached", {
          orgId: a.orgId,
          conversationId: a.conversationId,
          code: blocked,
        });
        return;
      }
      const reply = await ask(
        a,
        owed.deviceId,
        { op: "delete", conversationId: a.conversationId },
        b,
        SHORT_TIMEOUT_MS,
      );
      if (!reply.ok) throw new Error(`The device did not remove the session: ${reply.error}`);
      await store.clearPendingDelete(a.orgId, a.conversationId);
    },
  };
}
