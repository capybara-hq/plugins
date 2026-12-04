// The `conversation-target@1` provider (local agents spec, calls 6, 7, 11, 12): the agents a
// person added on their personal devices as targets of the new conversation page, and the calls
// the kernel owes an external conversation, each relayed to the device's `agents` host service
// with the kernel's person handle and the conversation's device.
//
// `targets()` never waits for a probe: it lists what the cache holds (device_state, agent_usage)
// and, when the detect result is older than a minute or an agent's usage older than ten, asks the
// daemon for a background probe whose result comes back as a device event (mirror.ts). Readiness
// is false with a reason (kept on the device's row for the plugin page) when the agent is not
// installed, too old, not logged in or the service cannot be reached (consent missing, host gate
// closed), and null while the device is offline or nothing was detected yet.

import type {
  ConversationsCtx,
  ConversationTarget,
  ConversationTargetCall,
  ConversationTargetInfo,
  DeviceAccessCtx,
  DevicePersonScope,
  DeviceServiceSpec,
  LocalizedName,
  Logger,
  PersonalDeviceView,
  TargetDeviceOptions,
  TargetOption,
} from "@capybara-hq/plugin-sdk";
import type { AgentDetection, AgentKind, AgentReply, AgentRequest } from "../daemon/protocol.js";
import { SERVICE } from "./service.js";
import type {
  AddedAgent,
  Blocked,
  ConversationOptions,
  ConversationRow,
  DeviceState,
  Owner,
  Store,
  UsageRow,
} from "./store.js";

/** A usage report older than this is refreshed in the background by a passive read. */
export const USAGE_REFRESH_MS = 10 * 60_000;
/** How long one asked-for detect may run before another replica or call asks again. */
const DETECT_CLAIM_GUARD_MS = 30_000;
/** How long one asked-for usage probe may run before it is asked again (agy takes 4–8 s). */
const USAGE_CLAIM_GUARD_MS = 60_000;

/** The daemon's answer to a start, send or answer: the agent runs once it returns. */
const TURN_TIMEOUT_MS = 60_000;
/** A stop, a delete or a background probe's acknowledgement. */
const SHORT_TIMEOUT_MS = 15_000;

export const OFFLINE_TEXT = "The device is offline.";

/** The targets in the order the page lists them, with their labels. */
// capybara:allow-module-state read-only list of the targets, never written
export const AGENT_TARGETS: readonly { kind: AgentKind; label: LocalizedName }[] = [
  { kind: "claude", label: { zh: "Claude Code", en: "Claude Code" } },
  { kind: "codex", label: { zh: "Codex", en: "Codex" } },
  { kind: "agy", label: { zh: "Antigravity", en: "Antigravity" } },
];

const labelOf = (kind: AgentKind): string =>
  AGENT_TARGETS.find((t) => t.kind === kind)?.label.en ?? kind;

const isKind = (x: string): x is AgentKind => AGENT_TARGETS.some((t) => t.kind === x);

/**
 * Refusals of `ctx.deviceAccess` a retry cannot fix (by name and code, so a second SDK copy's
 * error matches): the person must act first. Anything else (the machine did not answer) is thrown
 * for the kernel to retry.
 */
// capybara:allow-module-state read-only list of refusal codes, never written
const REFUSALS: readonly string[] = [
  "host_consent_missing",
  "host_gate_closed",
  "not_personal_device",
  "capability_missing",
  "no_device",
  "host_not_declared",
];

function refusalOf(e: unknown): Blocked | null {
  if (typeof e !== "object" || e === null) return null;
  const { name, code, message } = e as { name?: unknown; code?: unknown; message?: unknown };
  if (name !== "DeviceAccessError" || typeof code !== "string" || !REFUSALS.includes(code))
    return null;
  return { code, message: typeof message === "string" ? message : code };
}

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

const ENC = new TextEncoder();
const DEC = new TextDecoder();

const option = (o: { id: string; label: string }): TargetOption => ({
  id: o.id,
  label: { zh: o.label, en: o.label },
});

/** Whether the agent is ready on an online, reachable device, from its detect result. */
function readiness(d: AgentDetection | undefined): boolean | null {
  if (d === undefined) return null;
  if (!d.installed || d.outdated || d.loggedIn === false) return false;
  return d.loggedIn === true ? true : null;
}

export function createTarget(deps: TargetDeps): ConversationTarget {
  const { store, deviceAccess, conversations, log } = deps;
  const now = deps.now ?? (() => new Date());

  const request = async (
    at: DevicePersonScope,
    body: AgentRequest,
    timeoutMs: number,
    ifRunning = false,
  ): Promise<AgentReply> => {
    const raw = await deviceAccess.hostRequest(at, {
      service: SERVICE,
      body: ENC.encode(JSON.stringify(body)),
      timeoutMs,
      ...(ifRunning && { ifRunning: true }),
    });
    let reply: unknown;
    try {
      reply = JSON.parse(DEC.decode(raw));
    } catch {
      throw new Error("The local agents service sent an answer that is not JSON.");
    }
    if (
      typeof reply !== "object" ||
      reply === null ||
      typeof (reply as AgentReply).ok !== "boolean"
    )
      throw new Error("The local agents service sent an answer without ok.");
    return reply as AgentReply;
  };

  /** The person's device, or undefined when it is not one of their personal devices. */
  const deviceOf = async (a: ConversationTargetCall, deviceId: string) =>
    (await deviceAccess.personalDevices({ orgId: a.orgId, accountId: a.accountId })).find(
      (d) => d.deviceId === deviceId,
    );

  /**
   * Starts the service on the conversation's device, or finds it running. Returns the reason the
   * person must act on (offline, consent, host gate), or undefined once it runs; anything else
   * throws (the kernel retries the call).
   */
  const reach = async (
    a: ConversationTargetCall,
    deviceId: string,
  ): Promise<string | undefined> => {
    const device = await deviceOf(a, deviceId);
    if (device === undefined) return "This device is not one of your personal devices.";
    if (!device.online) return OFFLINE_TEXT;
    try {
      await deviceAccess.ensureHostService({ person: a.person, deviceId }, await deps.spec());
      return undefined;
    } catch (e) {
      const refused = refusalOf(e);
      if (refused === null) throw e;
      return refused.message;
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

  /** The daemon's start of the conversation: on its first message, or a later one if it never took. */
  const deliverStart = async (
    a: ConversationTargetCall & { conversationId: string },
    row: ConversationRow,
    text: string,
    messageId: string,
  ) => {
    const why = await reach(a, row.deviceId);
    if (why !== undefined) return failTurn(a, why);
    const reply = await request(
      { person: a.person, deviceId: row.deviceId },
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
      TURN_TIMEOUT_MS,
    );
    if (await settle(a, "start", reply)) await store.markStarted(a.orgId, row.conversationId);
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

  /**
   * Asks the device's daemon for the probes that are due (each claimed across replicas), after
   * making sure its service runs; returns why the service cannot be reached, as now known.
   */
  const refreshIfDue = async (
    a: ConversationTargetCall,
    device: PersonalDeviceView,
    state: DeviceState | undefined,
    kinds: AgentKind[],
    usage: UsageRow[],
  ): Promise<Blocked | null> => {
    const owner: Owner = { orgId: a.orgId, accountId: a.accountId };
    const blocked = state?.blocked ?? null;
    if (!device.online) return blocked;
    const at = now().getTime();
    const detectDue =
      state?.detectExpiresAt == null || state.detectExpiresAt.getTime() <= at || blocked !== null;
    const usageDue = kinds.filter((k) => {
      const u = usage.find((r) => r.deviceId === device.deviceId && r.kind === k);
      return u === undefined || at - u.fetchedAt.getTime() > USAGE_REFRESH_MS;
    });
    const asks: AgentRequest[] = [];
    if (
      detectDue &&
      (await store.claimRefresh(owner, device.deviceId, "detect", DETECT_CLAIM_GUARD_MS))
    )
      asks.push({ op: "detect", background: true });
    for (const kind of usageDue)
      if (await store.claimRefresh(owner, device.deviceId, `usage-${kind}`, USAGE_CLAIM_GUARD_MS))
        asks.push({ op: "usage", kind, background: true });
    if (asks.length === 0) return blocked;

    const scope = { person: a.person, deviceId: device.deviceId };
    try {
      await deviceAccess.ensureHostService(scope, await deps.spec());
    } catch (e) {
      const refused = refusalOf(e);
      if (refused === null) {
        log.warn("local-agents: the device's service did not start", {
          orgId: a.orgId,
          deviceId: device.deviceId,
          err: e instanceof Error ? e.message : String(e),
        });
        return blocked;
      }
      if (blocked?.code !== refused.code || blocked.message !== refused.message)
        await store.saveBlocked(owner, device.deviceId, refused);
      return refused;
    }
    if (blocked !== null) await store.saveBlocked(owner, device.deviceId, null);
    await Promise.all(
      asks.map((ask) =>
        request(scope, ask, SHORT_TIMEOUT_MS).then(
          (r) => {
            if (!r.ok)
              log.warn("local-agents: a background probe was refused", {
                orgId: a.orgId,
                deviceId: device.deviceId,
                error: r.error,
              });
          },
          (e: unknown) =>
            log.warn("local-agents: a background probe was not asked", {
              orgId: a.orgId,
              deviceId: device.deviceId,
              err: e instanceof Error ? e.message : String(e),
            }),
        ),
      ),
    );
    return null;
  };

  const deviceOptions = (
    added: AddedAgent,
    device: PersonalDeviceView,
    state: DeviceState | undefined,
    blocked: Blocked | null,
  ): TargetDeviceOptions => {
    const d = state?.detect?.find((x) => x.kind === added.kind);
    const ready = !device.online ? null : blocked !== null ? false : readiness(d);
    return {
      deviceId: device.deviceId,
      ready,
      models: (d?.models ?? []).slice(0, 200).map(option),
      efforts: (d?.efforts ?? []).slice(0, 50),
      modes: (d?.modes ?? []).slice(0, 50).map(option),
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
            await refreshIfDue(a, devices.get(id) as PersonalDeviceView, state, kinds, usage),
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
        // free mode: the daemon runs the agent in the person's home directory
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
      await deliverStart(a, row, a.text, a.messageId);
    },

    async send(a) {
      const row = await ownRow(a);
      if (row === undefined)
        return failTurn(a, "This conversation is not known to the local agents plugin.");
      // a start the daemon never took (the device was offline, consent was missing): start now
      if (!row.started) return deliverStart(a, row, a.text, a.messageId);
      const why = await reach(a, row.deviceId);
      if (why !== undefined) return failTurn(a, why);
      const reply = await request(
        { person: a.person, deviceId: row.deviceId },
        {
          op: "send",
          conversationId: row.conversationId,
          text: a.text,
          messageId: a.messageId,
          interrupt: a.interrupt,
        },
        TURN_TIMEOUT_MS,
      );
      await settle(a, "send", reply);
    },

    async answer(a) {
      const row = await ownRow(a);
      if (row === undefined)
        return failTurn(a, "This conversation is not known to the local agents plugin.");
      const why = await reach(a, row.deviceId);
      if (why !== undefined) return failTurn(a, why);
      const reply = await request(
        { person: a.person, deviceId: row.deviceId },
        {
          op: "answer",
          conversationId: row.conversationId,
          requestId: a.requestId,
          optionId: a.optionId,
        },
        TURN_TIMEOUT_MS,
      );
      await settle(a, "answer", reply);
    },

    async stop(a) {
      const row = await ownRow(a);
      if (row === undefined) return;
      const device = await deviceOf(a, row.deviceId);
      // nothing runs on a device that is away or whose service is not running
      if (device === undefined || !device.online) return;
      try {
        const reply = await request(
          { person: a.person, deviceId: row.deviceId },
          { op: "stop", conversationId: row.conversationId },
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

    async deleted(a) {
      const row = await store.conversation(a.orgId, a.conversationId);
      // the kernel's conversation id is authoritative: its row goes whoever holds it
      await store.removeConversation(a.orgId, a.conversationId);
      // the device is told only when it is the call's own person's and device
      if (row === undefined || row.accountId !== a.accountId || row.deviceId !== a.deviceId) return;
      // best effort: the kernel's conversation-deleted notice reaches the device's services too
      try {
        await request(
          { person: a.person, deviceId: row.deviceId },
          { op: "delete", conversationId: row.conversationId },
          SHORT_TIMEOUT_MS,
          true,
        );
      } catch (e) {
        log.info("local-agents: the device did not take the delete; the kernel's notice will", {
          orgId: a.orgId,
          conversationId: a.conversationId,
          err: e instanceof Error ? e.message : String(e),
        });
      }
    },
  };
}
