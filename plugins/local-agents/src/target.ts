import { effortsFor } from "./efforts.js";
// The personal conversation target lists detected tools. Preferences only control
// defaults and visibility. Passive discovery cannot start a service or ask for consent.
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
  SHORT_TIMEOUT_MS,
  START_BUDGET_MS,
} from "./device-link.js";
import { createRefresher } from "./refresh.js";
import { canDetect, selectAgent, validChoices } from "./selection.js";
import type { AddedAgent, ConversationOptions, ConversationRow, Store } from "./store.js";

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

export function createTarget(deps: TargetDeps): ConversationTarget {
  const { store, deviceAccess, conversations, log } = deps;
  const now = deps.now ?? (() => new Date());

  const request = daemonRequest(deviceAccess);

  /** The person's device, or undefined when it is not one of their personal devices. */
  const deviceOf = async (a: ConversationTargetCall, deviceId: string, b: Budget) => {
    const matches = (
      await bounded(
        deviceAccess.personalDevices({ orgId: a.orgId, accountId: a.accountId }),
        b.left(),
        b.signal,
        "Listing your devices",
      )
    ).filter((d) => d.deviceId === deviceId);
    return matches.length === 1 ? matches[0] : undefined;
  };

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
    launching = false,
  ): Promise<string | undefined> => {
    const device = await deviceOf(a, deviceId, b);
    if (device === undefined) return "not_personal_device";
    if (!device.online) return "offline";
    if (launching) {
      const [source] = await refresher.snapshot({ orgId: a.orgId, accountId: a.accountId }, [
        device,
      ]);
      if (!source || !canDetect(source)) return "not_running";
    }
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
    const blocked = await reach(a, row.deviceId, b, true);
    if (blocked === "offline") throw new Error(OFFLINE_TEXT);
    if (blocked !== undefined)
      return failTurn(a, blocked === "host_consent_missing" ? "policy" : "target_unavailable");
    // A slow ensure can outlive the report, a preference edit or the enrollment.
    const owner = { orgId: a.orgId, accountId: a.accountId };
    const device = await deviceOf(a, row.deviceId, b);
    if (!device) return failTurn(a, "target_unavailable");
    const [[source], preference, current, deleting] = await Promise.all([
      refresher.snapshot(owner, [device]),
      store.addedAgent(owner, row.deviceId, row.kind),
      store.conversation(a.orgId, row.conversationId),
      store.pendingDelete(a.orgId, row.conversationId),
    ]);
    if (!current || current.started || deleting) return;
    if (
      !source ||
      current.accountId !== a.accountId ||
      current.kind !== row.kind ||
      current.deviceId !== row.deviceId
    )
      return failTurn(a, "target_unavailable");
    if (!device.online) throw new Error(OFFLINE_TEXT);
    const latest = selectAgent(source, row.kind, preference ? [preference] : [], now().getTime());
    if (!mayLaunch(latest, row)) return failTurn(a, "target_unavailable");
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
    log,
    now,
  });

  const deviceOptions = (
    kind: AgentKind,
    deviceId: string,
    { detected: d, defaults, modes, ready }: ReturnType<typeof selectAgent>,
  ): TargetDeviceOptions => ({
    deviceId,
    ready,
    models: (d?.models ?? []).slice(0, 200).map((m) => ({
      ...option(m),
      ...(m.efforts !== undefined && { efforts: m.efforts }),
    })),
    efforts: (d?.efforts ?? []).slice(0, 50),
    modes: modes.map((m) => ({
      id: m.id,
      label: MODE_LABELS[kind][m.id] ?? option(m).label,
      launch: { agent: kind, mode: localAgentModePolicy(kind, "person", m.id).mode },
    })),
    defaults,
  });

  type StartCall = Parameters<ConversationTarget["start"]>[0];

  // A cold or unavailable device must not lose a message already committed by
  // the kernel. Keep explicit choices for retry, without inferring stale defaults.
  function firstOptions(
    a: StartCall,
    kind: AgentKind,
    selected: ReturnType<typeof selectAgent>,
  ): ConversationOptions {
    const defaults = selected.known ? selected.defaults : {};
    const model = a.model ?? defaults.model;
    const savedEffort = defaults.effort;
    let effort = a.effort;
    if (
      effort === undefined &&
      savedEffort &&
      selected.detected &&
      effortsFor(selected.detected, model).includes(savedEffort)
    )
      effort = savedEffort;
    return {
      cwd: a.project?.path ?? null,
      ...(model !== undefined && { model }),
      ...(effort !== undefined && { effort }),
      mode: a.mode ?? defaults.mode ?? localAgentModePolicy(kind, "person").mode,
    };
  }

  // Until the startup event arrives, leave the first message retryable.
  function mayLaunch(selected: ReturnType<typeof selectAgent>, row: ConversationRow) {
    if (selected.awaitingDetection)
      throw new Error("Local agent detection is pending. Retry the first message.");
    return (
      selected.visible &&
      selected.launchable &&
      selected.detected &&
      validChoices(selected.detected, row.options)
    );
  }

  async function launch(
    a: StartCall,
    deviceId: string,
    kind: AgentKind,
    b: Budget,
    recorded: ConversationRow | undefined,
  ) {
    const owner = { orgId: a.orgId, accountId: a.accountId };
    const device = await deviceOf(a, deviceId, b);
    if (!device) return failTurn(a, "target_unavailable");
    const [source] = await refresher.snapshot(owner, [device]);
    const preference = await store.addedAgent(owner, deviceId, kind);
    if (!source || preference?.showInPicker === false) return failTurn(a, "target_unavailable");
    if (!source.device.online) throw new Error(OFFLINE_TEXT);
    const selected = selectAgent(source, kind, preference ? [preference] : [], now().getTime());
    let row = recorded;
    if (!row) {
      const options = firstOptions(a, kind, selected);
      if (selected.known && selected.detected && !validChoices(selected.detected, options))
        return failTurn(a, "target_unavailable");
      row = await store.recordConversation({
        ...owner,
        conversationId: a.conversationId,
        deviceId,
        kind,
        options,
      });
    }
    if (row.accountId !== a.accountId || row.deviceId !== deviceId || row.kind !== kind)
      return failTurn(a, "target_unavailable");
    if (row.started) return;
    if (!mayLaunch(selected, row)) return failTurn(a, "target_unavailable");
    await deliverStart(a, row, a.text, a.messageId, b);
  }

  return {
    async targets(a) {
      a.signal.throwIfAborted();
      const owner = { orgId: a.orgId, accountId: a.accountId };
      const devices = await deviceAccess.personalDevices(owner);
      const sources = await refresher.snapshot(owner, devices);
      const preferences = await store.addedAgents(owner);
      a.signal.throwIfAborted();
      const at = now().getTime();
      const out: ConversationTargetInfo[] = [];
      for (const t of AGENT_TARGETS) {
        const on = sources.flatMap((source) => {
          const selected = selectAgent(source, t.kind, preferences, at);
          return selected.visible ? [deviceOptions(t.kind, source.device.deviceId, selected)] : [];
        });
        if (on.length)
          out.push({
            key: t.kind,
            label: t.label,
            icon: t.kind,
            description: capabilities(t.kind),
            devices: on,
          });
      }
      return out;
    },

    async start(a) {
      const b = budgetOf(a, START_BUDGET_MS);
      if (!isKind(a.targetKey) || a.deviceId === null) return failTurn(a, "target_unavailable");
      if (await store.pendingDelete(a.orgId, a.conversationId)) return;
      const row = await store.conversation(a.orgId, a.conversationId);
      if (row) {
        if (
          row.accountId !== a.accountId ||
          row.deviceId !== a.deviceId ||
          row.kind !== a.targetKey
        )
          return failTurn(a, "target_unavailable");
        if (row.started) return;
      }
      return launch(a, a.deviceId, a.targetKey, b, row);
    },

    async send(a): Promise<ConversationTargetResult> {
      const b = budgetOf(a, START_BUDGET_MS);
      const row = await ownRow(a);
      if (row === undefined) return failTurn(a, "resume_failed");
      // The kernel accepted the first message before issuing send. A lost
      // markStarted write cannot turn this new message into another launch.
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
     * until the daemon confirms it. Only a matching deleted invocation can deliver it.
     * The owed row remains after the kernel exhausts its delivery attempts.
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
      if (!device.online) throw new Error(OFFLINE_TEXT);
      const blocked = await reach(a, owed.deviceId, b);
      if (blocked === "offline") throw new Error(OFFLINE_TEXT);
      if (blocked !== undefined) {
        // Only a matching deletion callback can retry after the owner lifts the refusal.
        log.warn("local-agents: device refused deletion, session removal remains pending", {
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
