import {
  type ConversationTargetCall,
  DeviceAccessError,
  type DevicePersonHandle,
  type DeviceServiceSpec,
  type ExternalEvent,
  type LocalizedName,
  type PersonalDeviceView,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it } from "vitest";
import type { AgentDetection, AgentKind, AgentReply, UsageReport } from "../daemon/protocol.js";
import { createMirror, usageHint } from "../src/mirror.js";
import type {
  AddedAgent,
  Blocked,
  ConversationRow,
  DeviceState,
  Owner,
  Store,
  UsageRow,
} from "../src/store.js";
import { createTarget, OFFLINE_TEXT } from "../src/target.js";

const ORG = "org-1";
const ME = "acc-me";
const OTHER = "acc-other";
const MAC = "dev-mac";
const BOX = "dev-box";

// ---- an in-memory store with the semantics of the pg one ----

class MemStore implements Store {
  added: (AddedAgent & Owner)[] = [];
  states = new Map<string, DeviceState & Owner>();
  usageRows: (UsageRow & Owner)[] = [];
  claims = new Map<string, number>();
  rows = new Map<string, ConversationRow>();
  clock = () => Date.now();

  async addedAgents(o: Owner) {
    return this.added
      .filter((a) => a.orgId === o.orgId && a.accountId === o.accountId)
      .map(({ deviceId, kind, defaults }) => ({ deviceId, kind, defaults }));
  }
  async addedAgent(o: Owner, deviceId: string, kind: AgentKind) {
    return (await this.addedAgents(o)).find((a) => a.deviceId === deviceId && a.kind === kind);
  }
  private key(o: Owner, deviceId: string) {
    return `${o.orgId}/${o.accountId}/${deviceId}`;
  }
  async deviceStates(o: Owner, ids: string[]) {
    return ids.flatMap((id) => {
      const s = this.states.get(this.key(o, id));
      return s === undefined ? [] : [s];
    });
  }
  async usage(o: Owner, ids: string[]) {
    return this.usageRows.filter(
      (u) => u.orgId === o.orgId && u.accountId === o.accountId && ids.includes(u.deviceId),
    );
  }
  async claimRefresh(o: Owner, deviceId: string, what: string, guardMs: number) {
    const k = `${this.key(o, deviceId)}/${what}`;
    const at = this.claims.get(k);
    if (at !== undefined && at >= this.clock() - guardMs) return false;
    this.claims.set(k, this.clock());
    return true;
  }
  private state(o: Owner, deviceId: string): DeviceState & Owner {
    const k = this.key(o, deviceId);
    const s = this.states.get(k) ?? {
      ...o,
      deviceId,
      detect: null,
      detectExpiresAt: null,
      blocked: null,
    };
    this.states.set(k, s);
    return s;
  }
  async saveDetect(o: Owner, deviceId: string, detect: AgentDetection[], freshMs: number) {
    const s = this.state(o, deviceId);
    s.detect = detect;
    s.detectExpiresAt = new Date(this.clock() + freshMs);
  }
  async saveBlocked(o: Owner, deviceId: string, blocked: Blocked | null) {
    this.state(o, deviceId).blocked = blocked;
  }
  async saveUsage(
    o: Owner,
    deviceId: string,
    kind: AgentKind,
    report: UsageReport,
    hint: LocalizedName | null,
  ) {
    this.usageRows = this.usageRows.filter(
      (u) => !(u.orgId === o.orgId && u.deviceId === deviceId && u.kind === kind),
    );
    this.usageRows.push({ ...o, deviceId, kind, report, hint, fetchedAt: new Date(this.clock()) });
  }
  async conversation(orgId: string, id: string) {
    const r = this.rows.get(`${orgId}/${id}`);
    return r === undefined ? undefined : { ...r };
  }
  async recordConversation(row: Omit<ConversationRow, "started" | "frameEpoch" | "lastFrameId">) {
    const k = `${row.orgId}/${row.conversationId}`;
    if (!this.rows.has(k))
      this.rows.set(k, { ...row, started: false, frameEpoch: null, lastFrameId: null });
    return { ...(this.rows.get(k) as ConversationRow) };
  }
  async markStarted(orgId: string, id: string) {
    const r = this.rows.get(`${orgId}/${id}`);
    if (r) r.started = true;
  }
  async advanceFrame(orgId: string, id: string, epoch: string, frameId: number) {
    const r = this.rows.get(`${orgId}/${id}`);
    if (!r) return;
    if (r.frameEpoch !== epoch || r.lastFrameId === null || r.lastFrameId < frameId) {
      r.frameEpoch = epoch;
      r.lastFrameId = frameId;
    }
  }
  async removeConversation(orgId: string, id: string) {
    this.rows.delete(`${orgId}/${id}`);
  }
}

// ---- a fake ctx ----

const SPEC: DeviceServiceSpec = {
  name: "agents",
  runtime: "node",
  entry: "daemon.mjs",
  args: [],
  files: { "daemon.mjs": new Uint8Array([1]) },
  host: true,
};

type Mirrored =
  | { kind: "append"; orgId: string; conversationId: string; events: ExternalEvent[] }
  | { kind: "state"; orgId: string; conversationId: string; state: string }
  | { kind: "text"; orgId: string; conversationId: string; messageId: string; text: string };

const enc = new TextEncoder();
const dec = new TextDecoder();

function fakeCtx() {
  const devices: PersonalDeviceView[] = [
    { deviceId: MAC, name: "Mac", online: true, hostServices: null, outsideSandbox: true },
  ];
  const ensured: { person: unknown; deviceId: string; spec: DeviceServiceSpec }[] = [];
  const requests: { person: unknown; deviceId: string; body: Record<string, unknown> }[] = [];
  const mirrored: Mirrored[] = [];
  const logs: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  let ensureError: unknown;
  let reply: (body: Record<string, unknown>) => AgentReply | Promise<AgentReply> = () => ({
    ok: true,
  });
  const log = {
    info: (msg: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "info", msg, ...(fields && { fields }) }),
    warn: (msg: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "warn", msg, ...(fields && { fields }) }),
    error: (msg: string, fields?: Record<string, unknown>) =>
      logs.push({ level: "error", msg, ...(fields && { fields }) }),
  };
  const deviceAccess = {
    async personalDevices(args: { orgId: string; accountId: string }) {
      return args.accountId === ME && args.orgId === ORG ? devices : [];
    },
    async ensureHostService(at: unknown, spec: DeviceServiceSpec) {
      const { person, deviceId } = at as { person: unknown; deviceId: string };
      ensured.push({ person, deviceId, spec });
      if (ensureError !== undefined) throw ensureError;
      return { name: "agents", state: "running" as const, startedAt: "t" } as never;
    },
    async hostRequest(at: unknown, req: { service: string; body: Uint8Array }) {
      const { person, deviceId } = at as { person: unknown; deviceId: string };
      const body = JSON.parse(dec.decode(req.body)) as Record<string, unknown>;
      requests.push({ person, deviceId, body });
      return enc.encode(JSON.stringify(await reply(body)));
    },
  };
  const conversations = {
    async appendExternal(a: { orgId: string; conversationId: string; events: ExternalEvent[] }) {
      mirrored.push({ kind: "append", ...a });
    },
    async setExternalState(a: { orgId: string; conversationId: string; state: string }) {
      mirrored.push({ kind: "state", ...a });
    },
    streamExternalText(a: {
      orgId: string;
      conversationId: string;
      messageId: string;
      text: string;
    }) {
      mirrored.push({ kind: "text", ...a });
    },
  };
  return {
    devices,
    ensured,
    requests,
    mirrored,
    logs,
    log,
    deviceAccess,
    conversations,
    failEnsure: (e: unknown) => {
      ensureError = e;
    },
    answer: (fn: typeof reply) => {
      reply = fn;
    },
  };
}

const person = (): DevicePersonHandle => Object.freeze({ kind: "device-person" as const });

const call = (p = person()): ConversationTargetCall => ({
  orgId: ORG,
  accountId: ME,
  person: p,
  config: {},
  signal: new AbortController().signal,
});

const detection = (kind: AgentKind, over: Partial<AgentDetection> = {}): AgentDetection => ({
  kind,
  installed: true,
  version: "2.0.0",
  minVersion: "1.0",
  outdated: false,
  loggedIn: true,
  models: [{ id: `${kind}-big`, label: `${kind} big` }],
  efforts: ["low", "high"],
  modes: [{ id: "default", label: "Default" }],
  ...over,
});

let store: MemStore;
let c: ReturnType<typeof fakeCtx>;
let now: number;

beforeEach(() => {
  store = new MemStore();
  now = Date.parse("2026-12-04T10:00:00Z");
  store.clock = () => now;
  c = fakeCtx();
});

const target = () =>
  createTarget({
    store,
    deviceAccess: c.deviceAccess,
    conversations: c.conversations,
    spec: async () => SPEC,
    log: c.log,
    now: () => new Date(now),
  });

const mirror = () => createMirror({ store, conversations: c.conversations, log: c.log });

const event = (
  body: unknown,
  over: Partial<{ orgId: string; deviceId: string; accountId: string }> = {},
) => ({
  orgId: ORG,
  deviceId: MAC,
  accountId: ME,
  seq: 1,
  body: enc.encode(JSON.stringify(body)),
  ...over,
});

const add = (kind: AgentKind, deviceId = MAC, defaults = {}) =>
  store.added.push({ orgId: ORG, accountId: ME, deviceId, kind, defaults });

describe("targets", () => {
  it("lists only the added kinds, with detect options, readiness and defaults", async () => {
    add("claude", MAC, { model: "claude-big" });
    add("agy");
    await store.saveDetect(
      { orgId: ORG, accountId: ME },
      MAC,
      [
        detection("claude"),
        detection("codex"),
        detection("agy", { loggedIn: false, reason: "Antigravity is not logged in." }),
      ],
      60_000,
    );
    const list = await target().targets(call());
    expect(list.map((t) => t.key)).toEqual(["claude", "agy"]);
    expect(list[0]).toEqual({
      key: "claude",
      label: { zh: "Claude Code", en: "Claude Code" },
      devices: [
        {
          deviceId: MAC,
          ready: true,
          models: [{ id: "claude-big", label: { zh: "claude big", en: "claude big" } }],
          efforts: ["low", "high"],
          modes: [{ id: "default", label: { zh: "Default", en: "Default" } }],
          defaults: { model: "claude-big" },
        },
      ],
    });
    expect(list[1]?.devices[0]?.ready).toBe(false);
  });

  it("lists nothing and asks no device when nothing is added", async () => {
    expect(await target().targets(call())).toEqual([]);
    expect(c.ensured).toEqual([]);
  });

  it("reports an offline device as ready null and asks it nothing", async () => {
    add("codex");
    (c.devices[0] as PersonalDeviceView).online = false;
    const list = await target().targets(call());
    expect(list[0]?.devices[0]?.ready).toBeNull();
    expect(c.ensured).toEqual([]);
    expect(c.requests).toEqual([]);
  });

  it("leaves out an agent added on a device that is no longer the person's", async () => {
    add("codex", BOX);
    expect(await target().targets(call())).toEqual([]);
  });

  it("asks stale probes in the background with the call's person handle, never waiting for them", async () => {
    add("claude");
    const p = person();
    await target().targets(call(p));
    expect(c.ensured).toEqual([{ person: p, deviceId: MAC, spec: SPEC }]);
    expect(c.requests.map((r) => r.body)).toEqual([
      { op: "detect", background: true },
      { op: "usage", kind: "claude", background: true },
    ]);
    expect(c.requests.every((r) => r.person === p && r.deviceId === MAC)).toBe(true);
    // a second read within the claims' guard asks nothing again
    await target().targets(call());
    expect(c.requests).toHaveLength(2);
  });

  it("refreshes a cached detect after a minute and usage only after ten minutes", async () => {
    add("claude");
    const owner = { orgId: ORG, accountId: ME };
    await store.saveDetect(owner, MAC, [detection("claude")], 60_000);
    await store.saveUsage(owner, MAC, "claude", { windows: [] }, null);
    await target().targets(call());
    expect(c.requests).toEqual([]);
    now += 2 * 60_000;
    await target().targets(call());
    expect(c.requests.map((r) => r.body)).toEqual([{ op: "detect", background: true }]);
    now += 9 * 60_000;
    await target().targets(call());
    expect(c.requests.map((r) => r.body.op)).toEqual(["detect", "detect", "usage"]);
  });

  it("lists an agent pending on consent as not ready and keeps the step, ready once allowed", async () => {
    add("claude");
    const owner = { orgId: ORG, accountId: ME };
    await store.saveDetect(owner, MAC, [detection("claude")], 60_000);
    now += 2 * 60_000;
    const consent = new DeviceAccessError(
      "host_consent_missing",
      "Allow it on the machine: capybara-device services allow local-agents.agents",
    );
    c.failEnsure(consent);
    const list = await target().targets(call());
    expect(list[0]?.devices[0]?.ready).toBe(false);
    expect((await store.deviceStates(owner, [MAC]))[0]?.blocked).toEqual({
      code: "host_consent_missing",
      message: consent.message,
    });
    // the owner allowed it: the next read past the claim's guard finds it ready
    c.failEnsure(undefined);
    now += 31_000;
    const again = await target().targets(call());
    expect(again[0]?.devices[0]?.ready).toBe(true);
    expect((await store.deviceStates(owner, [MAC]))[0]?.blocked).toBeNull();
  });
});

describe("conversation calls", () => {
  const startArgs = (over: Record<string, unknown> = {}) => ({
    ...call(),
    conversationId: "conv-1",
    deviceId: MAC as string | null,
    targetKey: "claude",
    project: { name: "p", path: "/work/p" } as { name: string; path: string } | null,
    text: "hello",
    messageId: "m1",
    ...over,
  });

  it("start ensures the host service with the call's person handle and device, then starts the daemon", async () => {
    add("claude", MAC, { model: "claude-big", mode: "default" });
    const p = person();
    await target().start({ ...startArgs(), person: p, effort: "high" });
    expect(c.ensured).toEqual([{ person: p, deviceId: MAC, spec: SPEC }]);
    expect(c.requests).toEqual([
      {
        person: p,
        deviceId: MAC,
        body: {
          op: "start",
          conversationId: "conv-1",
          kind: "claude",
          cwd: "/work/p",
          model: "claude-big",
          effort: "high",
          mode: "default",
          text: "hello",
          messageId: "m1",
        },
      },
    ]);
    expect((await store.conversation(ORG, "conv-1"))?.started).toBe(true);
    expect(c.mirrored).toEqual([]);
  });

  it("free mode starts the daemon with cwd null", async () => {
    add("codex");
    await target().start(startArgs({ targetKey: "codex", project: null }));
    expect(c.requests[0]?.body).toMatchObject({ op: "start", cwd: null, kind: "codex" });
  });

  it("a consent refusal ends the turn failed with the kernel's message", async () => {
    add("claude");
    const msg = "Allow it on the machine: capybara-device services allow local-agents.agents";
    c.failEnsure(new DeviceAccessError("host_consent_missing", msg));
    await target().start(startArgs());
    expect(c.requests).toEqual([]);
    expect(c.mirrored).toEqual([
      {
        kind: "append",
        orgId: ORG,
        conversationId: "conv-1",
        events: [{ type: "external_turn", payload: { state: "failed", error: msg } }],
      },
      { kind: "state", orgId: ORG, conversationId: "conv-1", state: "idle" },
    ]);
    expect((await store.conversation(ORG, "conv-1"))?.started).toBe(false);
  });

  it("an offline device ends the turn failed, and a later send starts the conversation", async () => {
    add("claude");
    (c.devices[0] as PersonalDeviceView).online = false;
    await target().start(startArgs());
    expect(c.mirrored[0]).toEqual({
      kind: "append",
      orgId: ORG,
      conversationId: "conv-1",
      events: [{ type: "external_turn", payload: { state: "failed", error: OFFLINE_TEXT } }],
    });
    (c.devices[0] as PersonalDeviceView).online = true;
    await target().send({
      ...call(),
      conversationId: "conv-1",
      deviceId: MAC,
      text: "again",
      messageId: "m2",
      interrupt: false,
    });
    expect(c.requests[0]?.body).toMatchObject({ op: "start", text: "again", messageId: "m2" });
  });

  it("a machine that does not answer throws for the kernel to retry", async () => {
    add("claude");
    c.failEnsure(new Error("The device did not answer in time."));
    await expect(target().start(startArgs())).rejects.toThrow(/did not answer/);
    expect(c.mirrored).toEqual([]);
  });

  it("a daemon refusal it reported itself is not reported twice; one it did not is a failed turn", async () => {
    add("claude");
    c.answer(() => ({ ok: false, error: "The agent could not start.", reported: true }));
    await target().start(startArgs());
    expect(c.mirrored).toEqual([]);
    await target().start(startArgs({ conversationId: "conv-2" }));
    expect(c.mirrored).toEqual([]);
    c.answer(() => ({ ok: false, error: "This conversation has no session on this device." }));
    await store.markStarted(ORG, "conv-2");
    await target().send({
      ...call(),
      conversationId: "conv-2",
      deviceId: MAC,
      text: "x",
      messageId: "m3",
      interrupt: true,
    });
    expect(c.requests.at(-1)?.body).toEqual({
      op: "send",
      conversationId: "conv-2",
      text: "x",
      messageId: "m3",
      interrupt: true,
    });
    expect(c.mirrored[0]).toMatchObject({
      kind: "append",
      events: [
        {
          type: "external_turn",
          payload: { state: "failed", error: "This conversation has no session on this device." },
        },
      ],
    });
  });

  it("answer, stop and deleted reach the daemon for the conversation's own device", async () => {
    add("claude");
    await target().start(startArgs());
    await target().answer({
      ...call(),
      conversationId: "conv-1",
      deviceId: MAC,
      requestId: "r1",
      optionId: "allow",
    });
    await target().stop({ ...call(), conversationId: "conv-1", deviceId: MAC });
    await target().deleted({ ...call(), conversationId: "conv-1", deviceId: MAC });
    expect(c.requests.map((r) => r.body)).toEqual([
      expect.objectContaining({ op: "start" }),
      { op: "answer", conversationId: "conv-1", requestId: "r1", optionId: "allow" },
      { op: "stop", conversationId: "conv-1" },
      { op: "delete", conversationId: "conv-1" },
    ]);
    expect(await store.conversation(ORG, "conv-1")).toBeUndefined();
  });

  it("refuses a later call made for another person's conversation", async () => {
    add("claude");
    await target().start(startArgs());
    await target().send({
      ...call(),
      accountId: OTHER,
      conversationId: "conv-1",
      deviceId: MAC,
      text: "x",
      messageId: "m9",
      interrupt: false,
    });
    expect(c.requests.filter((r) => r.body.op === "send")).toEqual([]);
  });
});

describe("the mirror of device events", () => {
  const owner = { orgId: ORG, accountId: ME };
  const startConv = async (id = "conv-1", accountId = ME, deviceId = MAC) =>
    store.recordConversation({
      orgId: ORG,
      conversationId: id,
      accountId,
      deviceId,
      kind: "claude",
      options: { cwd: null },
    });

  const message = (messageId: string, text: string): ExternalEvent => ({
    type: "external_message",
    payload: { messageId, role: "assistant", text },
  });

  it("mirrors events, state and partial text in order", async () => {
    await startConv();
    const m = mirror();
    await m(event({ conversationId: "conv-1", id: 1, state: "running" }));
    await m(event({ conversationId: "conv-1", delta: { messageId: "a1", text: "Hel" } }));
    await m(event({ conversationId: "conv-1", id: 2, events: [message("a1", "Hello")] }));
    await m(event({ conversationId: "conv-1", id: 3, state: "idle" }));
    expect(c.mirrored).toEqual([
      { kind: "state", orgId: ORG, conversationId: "conv-1", state: "running" },
      { kind: "text", orgId: ORG, conversationId: "conv-1", messageId: "a1", text: "Hel" },
      { kind: "append", orgId: ORG, conversationId: "conv-1", events: [message("a1", "Hello")] },
      { kind: "state", orgId: ORG, conversationId: "conv-1", state: "idle" },
    ]);
  });

  it("drops a body the daemon sent again after a crash (same epoch and id), from the stored pair", async () => {
    await startConv();
    const turn: ExternalEvent = { type: "external_turn", payload: { state: "ended" } };
    await mirror()(
      event({ conversationId: "conv-1", epoch: "ep-aaaaaaaa", id: 7, events: [turn] }),
    );
    // another replica, no memory shared: the stored pair decides
    await mirror()(
      event({ conversationId: "conv-1", epoch: "ep-aaaaaaaa", id: 7, events: [turn] }),
    );
    await mirror()(
      event({ conversationId: "conv-1", epoch: "ep-aaaaaaaa", id: 5, events: [turn] }),
    );
    expect(c.mirrored).toHaveLength(1);
    const row = await store.conversation(ORG, "conv-1");
    expect([row?.frameEpoch, row?.lastFrameId]).toEqual(["ep-aaaaaaaa", 7]);
  });

  it("mirrors the bodies of a new daemon epoch whatever their ids, the resume failure included", async () => {
    await startConv();
    const m = mirror();
    await m(event({ conversationId: "conv-1", epoch: "ep-old00000", id: 40, state: "idle" }));
    // the daemon's state directory was wiped: its ids start again under a new epoch
    const failed: ExternalEvent = {
      type: "external_turn",
      payload: {
        state: "failed",
        error:
          "The agent could not pick its session up again after a restart. Start a new conversation.",
      },
    };
    await m(event({ conversationId: "conv-1", epoch: "ep-new00000", id: 1, events: [failed] }));
    await m(event({ conversationId: "conv-1", epoch: "ep-new00000", id: 2, state: "idle" }));
    expect(c.mirrored.slice(1)).toEqual([
      { kind: "append", orgId: ORG, conversationId: "conv-1", events: [failed] },
      { kind: "state", orgId: ORG, conversationId: "conv-1", state: "idle" },
    ]);
    const row = await store.conversation(ORG, "conv-1");
    expect([row?.frameEpoch, row?.lastFrameId]).toEqual(["ep-new00000", 2]);
    // and within the new epoch a repeat is still dropped
    await m(event({ conversationId: "conv-1", epoch: "ep-new00000", id: 2, state: "idle" }));
    expect(c.mirrored).toHaveLength(3);
  });

  it("drops an event for an unknown conversation with a log", async () => {
    await mirror()(event({ conversationId: "conv-x", id: 1, state: "running" }));
    expect(c.mirrored).toEqual([]);
    expect(c.logs.some((l) => l.level === "warn" && l.fields?.conversationId === "conv-x")).toBe(
      true,
    );
  });

  it("never mirrors into a conversation of another person, device or org", async () => {
    await startConv("conv-other", OTHER, BOX);
    await startConv("conv-mine-box", ME, BOX);
    const m = mirror();
    await m(event({ conversationId: "conv-other", id: 1, state: "running" }));
    await m(event({ conversationId: "conv-mine-box", id: 1, state: "running" }));
    await m(
      event(
        { conversationId: "conv-mine-box", id: 2, state: "running" },
        { orgId: "org-2", deviceId: BOX },
      ),
    );
    expect(c.mirrored).toEqual([]);
    expect(c.logs.filter((l) => l.level === "warn")).toHaveLength(3);
  });

  it("drops a kernel refusal and moves on, but lets other failures be redelivered", async () => {
    await startConv();
    const refusing = createMirror({
      store,
      conversations: {
        ...c.conversations,
        async appendExternal() {
          throw Object.assign(new Error("not a live external conversation"), {
            name: "CtxReadError",
            code: "invalid_args",
          });
        },
      },
      log: c.log,
    });
    await refusing(event({ conversationId: "conv-1", id: 1, events: [message("a", "x")] }));
    expect((await store.conversation(ORG, "conv-1"))?.lastFrameId).toBe(1);
    const failing = createMirror({
      store,
      conversations: {
        ...c.conversations,
        async appendExternal() {
          throw new Error("database is down");
        },
      },
      log: c.log,
    });
    await expect(
      failing(event({ conversationId: "conv-1", id: 2, events: [message("b", "y")] })),
    ).rejects.toThrow(/database/);
    expect((await store.conversation(ORG, "conv-1"))?.lastFrameId).toBe(1);
  });

  it("stores a background detect and usage report as the device's cache, with the usage hint", async () => {
    await mirror()(event({ id: 1, detect: [detection("claude"), { kind: "evil" }] }));
    const [state] = await store.deviceStates(owner, [MAC]);
    expect(state?.detect?.map((d) => d.kind)).toEqual(["claude"]);
    expect(state?.detectExpiresAt?.getTime()).toBe(now + 60_000);
    await mirror()(
      event({
        id: 2,
        usage: {
          kind: "codex",
          report: {
            windows: [
              { id: "5h", label: "5 hours", usedPercent: 40, resetsAt: null },
              { id: "weekly", label: "Week", usedPercent: 92, resetsAt: "2026-12-07T00:00:00Z" },
            ],
            plan: "pro",
            account: "me@example.com",
          },
        },
      }),
    );
    const [u] = await store.usage(owner, [MAC]);
    expect(u?.kind).toBe("codex");
    expect(u?.hint).toEqual({ zh: "每周剩 8%", en: "8% left this week" });
    expect(c.mirrored).toEqual([]);
  });
});

describe("usageHint", () => {
  it("names the window with the least left and never the login account", () => {
    const report: UsageReport = {
      windows: [
        { id: "5h", label: "5 hours", usedPercent: 97.6, resetsAt: null },
        { id: "weekly", label: "Week", usedPercent: 10, resetsAt: null },
      ],
      account: "me@example.com",
    };
    const hint = usageHint(report);
    expect(hint).toEqual({ zh: "5 小时内剩 2%", en: "2% left for 5 hours" });
    expect(JSON.stringify(hint)).not.toContain("example.com");
    expect(usageHint({ unsupported: true, reason: "no" })).toBeNull();
    expect(
      usageHint({
        windows: [{ id: "gemini-pro", label: "Gemini Pro", usedPercent: 30, resetsAt: null }],
      }),
    ).toEqual({ zh: "Gemini Pro剩 70%", en: "70% left (Gemini Pro)" });
  });
});
