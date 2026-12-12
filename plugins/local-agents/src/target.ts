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

import { randomUUID } from "node:crypto";
import type {
  ConversationsCtx,
  ConversationTarget,
  ConversationTargetCall,
  ConversationTargetInfo,
  DeviceAccessCtx,
  DeviceServiceSpec,
  ExtensionContext,
  LocalizedName,
  Logger,
  PersonalDeviceView,
  SignedApproval,
  TargetDeviceOptions,
  TargetOption,
} from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind, AgentReply, AgentRequest } from "../daemon/protocol.js";
import { needsSignature } from "../daemon/protocol.js";
import {
  bounded,
  CALL_BUDGET_MS,
  daemonRequest,
  refusalOf,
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
];

export const labelOf = (kind: AgentKind): string =>
  AGENT_TARGETS.find((t) => t.kind === kind)?.label.en ?? kind;

export const isKind = (x: string): x is AgentKind => AGENT_TARGETS.some((t) => t.kind === x);

const isNotRunning = (e: unknown): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { name?: unknown }).name === "DeviceAccessError" &&
  (e as { code?: unknown }).code === "not_running";

export interface TargetDeps {
  kv: Pick<ExtensionContext["kv"], "get" | "set" | "del">;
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

function startSigning(
  kind: AgentKind,
  mode: string,
  root: string,
  retry?: { requestId: string; conversationId: string },
): NonNullable<TargetOption["signing"]> {
  return {
    text: "start-mode",
    scope: {
      agent: labelOf(kind),
      mode,
      root,
      modes: [mode],
      roots: [root],
      initiators: ["person"],
      ...(retry && { ...retry, optionId: "start" }),
    },
  };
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
    approval?: SignedApproval,
  ): Promise<AgentReply> => {
    b.signal.throwIfAborted();
    const ms = Math.min(cap, b.left());
    return bounded(
      request({ person: a.person, deviceId }, body, ms, ifRunning, approval),
      ms,
      b.signal,
      "The local agents service",
    );
  };

  /**
   * Starts the service on the conversation's device, or finds it running. Returns the reason the
   * person must act on (offline, consent) with whether it is the device being offline,
   * or undefined once it runs; anything else throws (the kernel retries the call).
   */
  const reach = async (
    a: ConversationTargetCall,
    deviceId: string,
    b: Budget,
    approval?: SignedApproval,
  ): Promise<{ why: string; offline: boolean } | undefined> => {
    const device = await deviceOf(a, deviceId, b);
    if (device === undefined)
      return { why: "This device is not one of your personal devices.", offline: false };
    if (!device.online) return { why: OFFLINE_TEXT, offline: true };
    try {
      await bounded(
        (async () =>
          deviceAccess.ensureHostService(
            { person: a.person, deviceId },
            await deps.spec(),
            approval ? { approvals: [approval] } : undefined,
          ))(),
        b.left(),
        b.signal,
        "Starting the local agents service",
      );
      return undefined;
    } catch (e) {
      const refused = refusalOf(e);
      if (refused === null) throw e;
      return { why: refused.message, offline: false };
    }
  };

  /** Ends the turn as failed with `error`, which the person sees in the conversation. */
  const failTurn = async (a: { orgId: string; conversationId: string }, error: string) => {
    await conversations.appendExternal({
      orgId: a.orgId,
      conversationId: a.conversationId,
      events: [{ type: "external_turn", payload: { state: "failed", error } }],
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
    log.warn("local-agents: the device refused a call", {
      orgId: a.orgId,
      conversationId: a.conversationId,
      op,
      error: reply.error,
    });
    if (reply.reported !== true) await failTurn(a, reply.error);
    return false;
  };

  const retryKey = (row: ConversationRow) => `retry-start:${row.orgId}:${row.conversationId}`;
  // Keep the message only until the next signed attempt. No approval is cached.
  const requestStartAgain = async (
    row: ConversationRow,
    mode: string,
    text: string,
    messageId: string,
  ) => {
    const requestId = `start-${randomUUID()}`;
    const root = row.options.cwd ?? `~/.capybara/workspace/${row.deviceId}`;
    await deps.kv.set(retryKey(row), JSON.stringify({ requestId, text, messageId }), {
      ttlSeconds: 3600,
    });
    await conversations.appendExternal({
      orgId: row.orgId,
      conversationId: row.conversationId,
      events: [
        {
          type: "external_request",
          payload: {
            requestId,
            title: `Retry starting ${labelOf(row.kind)} in ${mode} mode?`,
            detail:
              "The device could not verify the previous signature. Sign again to retry the message within one hour.",
            options: [
              {
                id: "start",
                label: { en: "Sign and retry", zh: "签名并重试" },
                signing: startSigning(row.kind, mode, root, {
                  requestId,
                  conversationId: row.conversationId,
                }),
              },
              { id: "cancel", label: { en: "Cancel", zh: "取消" } },
            ],
          },
        },
      ],
    });
  };

  /** The daemon's start of the conversation: on its first message, or a later one if it never took. */
  const deliverStart = async (
    a: ConversationTargetCall & { conversationId: string; approval?: SignedApproval },
    row: ConversationRow,
    text: string,
    messageId: string,
    b: Budget,
  ) => {
    const blocked = await reach(a, row.deviceId, b, a.approval);
    if (blocked !== undefined) return failTurn(a, blocked.why);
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
      false,
      a.approval,
    );
    b.signal.throwIfAborted();
    if (await settle(a, "start", reply)) {
      await store.markStarted(a.orgId, row.conversationId);
    } else if (
      !reply.ok &&
      reply.code === "start_signature_required" &&
      row.options.mode &&
      needsSignature(row.options.mode)
    ) {
      await requestStartAgain(row, row.options.mode, text, messageId);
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
    // a machine whose owner refused host services keeps the agent from running
    const ready = !device.online
      ? null
      : blocked !== null || device.hostServices === "never"
        ? false
        : readiness(d);
    return {
      deviceId: device.deviceId,
      ready,
      models: (d?.models ?? []).slice(0, 200).map(option),
      efforts: (d?.efforts ?? []).slice(0, 50),
      modes: (d?.modes ?? []).slice(0, 50).map((m) => ({
        ...option(m),
        ...(needsSignature(m.id) && {
          signing: startSigning(added.kind, m.id, "$project"),
        }),
      })),
      defaults: added.defaults,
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
      const listed = added.filter((x) => devices.has(x.deviceId));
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
        const on = listed.filter((x) => x.kind === t.kind);
        if (on.length === 0) continue;
        out.push({
          key: t.kind,
          label: t.label,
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
      if (!isKind(a.targetKey)) return failTurn(a, `There is no local agent ${a.targetKey}.`);
      if (a.deviceId === null) return failTurn(a, "The conversation has no device.");
      const owner = { orgId: a.orgId, accountId: a.accountId };
      const added = await store.addedAgent(owner, a.deviceId, a.targetKey);
      if (added === undefined)
        return failTurn(
          a,
          `${labelOf(a.targetKey)} is not added on this device. Add it on the Local agents page.`,
        );
      const options: ConversationOptions = {
        // In free mode the daemon resolves the workspace from the signed scope.
        cwd: a.project?.path ?? null,
        ...((a.model ?? added.defaults.model) !== undefined && {
          model: a.model ?? added.defaults.model,
        }),
        ...((a.effort ?? added.defaults.effort) !== undefined && {
          effort: a.effort ?? added.defaults.effort,
        }),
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

    async send(a) {
      const b = budgetOf(a, START_BUDGET_MS);
      const row = await ownRow(a);
      if (row === undefined)
        return failTurn(a, "This conversation is not known to the local agents plugin.");
      // a start the daemon never took, or whose reply was lost: the daemon takes this message
      // as the start, or as the next message of the start it took
      if (!row.started) return deliverStart(a, row, a.text, a.messageId, b);
      const blocked = await reach(a, row.deviceId, b);
      if (blocked !== undefined) return failTurn(a, blocked.why);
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
      await settle(a, "send", reply);
    },

    /**
     * A signed start retry redelivers the original message. Other answers go to the
     * waiting agent without ending its turn or changing its state. The daemon closes a
     * request nobody can answer any more (`external_request_closed`, so the kernel refuses later
     * answers); an answer that crossed that close is refused by the daemon and only logged. A
     * device that is offline throws, so the kernel delivers the answer again once it is back (the
     * agent still waits there); one that refuses the service leaves a notice.
     */
    async answer(a) {
      const b = budgetOf(a, START_BUDGET_MS);
      const row = await ownRow(a);
      if (row === undefined) return;
      if (a.requestId.startsWith("start-")) {
        if (row.started) return;
        const key = retryKey(row);
        const saved = await deps.kv.get(key);
        if (!saved)
          return answerNotDelivered(a, "This start request expired. Send the message again.");
        const pending = JSON.parse(saved) as { requestId: string; text: string; messageId: string };
        if (pending.requestId !== a.requestId) return;
        if (a.optionId === "start") {
          await deliverStart(a, row, pending.text, pending.messageId, b);
          // A second refusal replaces this request with a new one.
          if ((await deps.kv.get(key)) !== saved) return;
        }
        await deps.kv.del(key);
        return;
      }
      const blocked = await reach(a, row.deviceId, b, a.approval);
      if (blocked?.offline === true) throw new Error(OFFLINE_TEXT);
      if (blocked !== undefined) {
        log.warn("local-agents: an answer could not reach the device", {
          orgId: a.orgId,
          conversationId: a.conversationId,
          error: blocked.why,
        });
        return answerNotDelivered(a, blocked.why);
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
        false,
        a.approval,
      );
      b.signal.throwIfAborted();
      if (reply.ok) return;
      // a request closed meanwhile (its close is on its way to the kernel): nothing to do
      const fields = { orgId: a.orgId, conversationId: a.conversationId, error: reply.error };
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
        if (!row.started) await deps.kv.del(retryKey(row));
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
      if (blocked?.offline === true) throw new Error(blocked.why);
      if (blocked !== undefined) {
        // a refusal only the person can lift: kept owed for the next contact
        log.warn("local-agents: a deletion stays owed until the device can be reached", {
          orgId: a.orgId,
          conversationId: a.conversationId,
          error: blocked.why,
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
