import type { ConversationTarget, ExtensionContext } from "@capybara-hq/plugin-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import extension from "../src/index.js";
import type { ServiceEvent } from "../src/mirror.js";
import * as service from "../src/service.js";
import * as stores from "../src/store.js";
import { BOX, enc, fakeCtx, MAC, ME, MemStore, ORG, OTHER, person } from "./fixtures/mem.js";

const owner = { orgId: ORG, accountId: ME };
const conversationId = "conv-1";
const frame = { conversationId, epoch: "ep-aaaaaaaa" };
const cursor = { frameEpoch: frame.epoch, lastFrameId: 1 };

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}

async function setup() {
  const c = fakeCtx();
  const store = new MemStore();
  const forbidden = vi.fn((operation: string): never => {
    throw new Error(`Unexpected ${operation}`);
  });
  const checkBoundary = () => expect(forbidden.mock.calls).toEqual([]);
  onTestFinished(() => {
    try {
      checkBoundary();
    } finally {
      vi.restoreAllMocks();
    }
  });
  const pgStore = vi.spyOn(stores, "pgStore").mockReturnValue(store);
  const loader = vi.spyOn(service, "serviceSpecLoader").mockReturnValue(() => forbidden("spec"));
  const provide = vi.fn<(point: string, target: ConversationTarget) => void>();
  const onServiceEvent =
    vi.fn<(name: string, handler: (event: ServiceEvent) => Promise<void>) => void>();
  const ctx = {
    get db() {
      return forbidden("db");
    },
    log: c.log,
    ui: { query: vi.fn(), action: vi.fn() },
    provide,
    conversations: c.conversations,
    deviceAccess: {
      ...c.deviceAccess,
      onServiceEvent,
      ensureHostService: () => forbidden("ensureHostService"),
      hostRequest: () => forbidden("hostRequest"),
    },
  };
  await extension.setup(ctx as unknown as ExtensionContext);
  expect(pgStore).toHaveBeenCalledTimes(1);
  expect(loader).toHaveBeenCalledTimes(1);
  expect(provide.mock.calls).toEqual([["conversation-target@1", expect.any(Object)]]);
  expect(onServiceEvent.mock.calls).toEqual([["agents", expect.any(Function)]]);
  const target = provide.mock.calls[0]?.[1];
  const handle = onServiceEvent.mock.calls[0]?.[1];
  if (!target || !handle) throw new Error("Missing target or service callback");
  const call = { ...owner, person: person(), config: {}, signal: new AbortController().signal };
  const record = () =>
    store.recordConversation({
      ...owner,
      conversationId,
      deviceId: MAC,
      kind: "claude",
      options: { cwd: null },
    });
  return { c, ctx, store, target, call, handle, record, checkBoundary };
}

it("registers a target that lists owned offline agents in canonical order", async () => {
  const { c, ctx, store, target, call } = await setup();
  c.devices.splice(0, 1, {
    deviceId: MAC,
    name: "Mac",
    online: false,
    hostServices: true,
    restartingHostServices: [],
    lastSeenAt: null,
    hostServiceStarts: [],
  });
  const defaults = { model: "chosen", effort: "high" };
  store.added.push(
    { ...owner, deviceId: MAC, kind: "codex", showInPicker: true, defaults: { ...defaults } },
    { ...owner, deviceId: MAC, kind: "claude", showInPicker: true, defaults: { ...defaults } },
    { ...owner, deviceId: BOX, kind: "agy", showInPicker: true, defaults: {} },
    { ...owner, accountId: OTHER, deviceId: MAC, kind: "agy", showInPicker: true, defaults: {} },
  );
  const added = vi.spyOn(store, "addedAgents");
  const devices = vi.spyOn(ctx.deviceAccess, "personalDevices");
  const list = await target.targets(call);
  expect(added.mock.calls).toEqual([[owner]]);
  expect(devices.mock.calls).toEqual([[owner]]);
  const expected = (key: string, mode: string) =>
    expect.objectContaining({
      key,
      devices: [
        expect.objectContaining({
          deviceId: MAC,
          ready: null,
          defaults: { ...defaults, mode },
          modes: [expect.objectContaining({ id: mode, launch: { agent: key, mode } })],
        }),
      ],
    });
  expect(list).toEqual([expected("claude", "manual"), expected("codex", "read-only")]);
});

async function running() {
  const { c, store, handle, record } = await setup();
  await record();
  const emit = (seq: number, body: object) =>
    handle({
      ...owner,
      deviceId: MAC,
      seq,
      body: enc.encode(JSON.stringify({ ...frame, ...body })),
    });
  await emit(1, { id: 1, state: "running" });
  const row = () => store.conversation(ORG, conversationId);
  expect(await row()).toMatchObject(cursor);
  const baseline = [...c.mirrored];
  expect(baseline).toEqual([{ kind: "state", orgId: ORG, conversationId, state: "running" }]);
  const delta = (seq: number, text: string) =>
    emit(seq, { id: 2, delta: { messageId: "a1", text } });
  return { c, delta, row, baseline };
}

it("awaits draft acceptance before a serial producer delivers the next chunk", async () => {
  const { c, delta, row, baseline } = await running();
  const entered = gate();
  const release = gate();
  const accept = c.conversations.streamExternalText;
  const sink = vi
    .spyOn(c.conversations, "streamExternalText")
    .mockImplementationOnce(async (args) => {
      entered.open();
      await release.promise;
      await accept(args);
    });
  const completed: string[] = [];
  const producer = (async () => {
    await delta(2, "Hel");
    completed.push("Hel");
    await delta(3, "lo");
    completed.push("lo");
  })();
  try {
    await entered.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sink).toHaveBeenCalledTimes(1);
    expect(completed).toEqual([]);
    expect(c.mirrored).toEqual(baseline);
  } finally {
    release.open();
    await producer;
  }
  const chunks = ["Hel", "lo"].map((text) => ({
    orgId: ORG,
    conversationId,
    messageId: "a1",
    text,
  }));
  expect(sink.mock.calls).toEqual(chunks.map((chunk) => [chunk]));
  expect(c.mirrored).toEqual([...baseline, ...chunks.map((chunk) => ({ kind: "text", ...chunk }))]);
  expect(await row()).toMatchObject(cursor);
});

it("rejects an in-flight send while the owned device lookup is still pending", async () => {
  const { c, ctx, store, target, call, record, checkBoundary } = await setup();
  await record();
  await store.markStarted(ORG, conversationId);
  const entered = gate();
  const release = gate();
  const lookup = release.promise.then(() => c.devices);
  vi.spyOn(ctx.deviceAccess, "personalDevices").mockImplementationOnce(() => {
    entered.open();
    return lookup;
  });
  const controller = new AbortController();
  const reason = new Error("Cancelled during device lookup");
  const outcome = target
    .send({
      ...call,
      signal: controller.signal,
      conversationId,
      deviceId: MAC,
      text: "next",
      messageId: "m2",
      interrupt: false,
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  try {
    await entered.promise;
    controller.abort(reason);
    expect(
      await Promise.race([outcome, new Promise<void>((resolve) => setImmediate(resolve))]),
    ).toBe(reason);
    checkBoundary();
    expect(c.mirrored).toEqual([]);
  } finally {
    release.open();
    await lookup;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  checkBoundary();
  expect(c.mirrored).toEqual([]);
});

it("discards a refused draft without retrying, advancing the cursor or logging private details", async () => {
  const { c, delta, row, baseline } = await running();
  const entered = gate();
  const release = gate();
  const sink = vi.spyOn(c.conversations, "streamExternalText").mockImplementationOnce(async () => {
    entered.open();
    await release.promise;
    throw new Error("private refusal");
  });
  const pending = delta(2, "private draft");
  try {
    await entered.promise;
    expect(c.mirrored).toEqual(baseline);
  } finally {
    release.open();
    await pending;
  }
  expect(sink).toHaveBeenCalledTimes(1);
  expect(c.mirrored).toEqual(baseline);
  expect(await row()).toMatchObject(cursor);
  expect(c.logs).toEqual([
    {
      level: "warn",
      msg: "local-agents: partial text not streamed",
      fields: { orgId: ORG, deviceId: MAC, seq: 2 },
    },
  ]);
});

it("returns only the supplied command or goal observation without touching a device or mirror", async () => {
  const { target, call, c, ctx } = await setup();
  const devices = vi.spyOn(ctx.deviceAccess, "personalDevices");
  const input = { ...call, deviceId: MAC, conversationId };
  expect(target.localReadInputV1).toEqual({ readLocalCommands: true, readLocalGoal: true });
  const commands = Object.freeze([
    Object.freeze({ name: "explain", acceptsInput: true, hint: "<topic>" }),
    Object.freeze({ name: "search", acceptsInput: true, hint: "" }),
    Object.freeze({ name: "status" }),
  ]);
  for (const observation of [
    { state: "reported", source: "acp", commands },
    { state: "reported", source: "claude", commands: [] },
    { state: "reported", source: "codex", controls: ["goal.read"] },
    { state: "unknown" },
  ] as const) {
    const value = Object.freeze(observation);
    await expect(
      target.readLocalCommands?.({ ...input, method: "readLocalCommands", observation: value }),
    ).resolves.toBe(value);
  }
  for (const observation of [
    {
      state: "present",
      objective: "Review the draft",
      status: "paused",
      tokensUsed: 12,
      timeUsedSeconds: 3,
    },
    { state: "absent" },
    { state: "unknown" },
    { state: "unavailable", reason: "stale" },
  ] as const) {
    const value = Object.freeze(observation);
    await expect(
      target.readLocalGoal?.({ ...input, method: "readLocalGoal", observation: value }),
    ).resolves.toBe(value);
  }
  expect(devices).not.toHaveBeenCalled();
  expect(c.mirrored).toEqual([]);
  expect(c.logs).toEqual([]);
});
