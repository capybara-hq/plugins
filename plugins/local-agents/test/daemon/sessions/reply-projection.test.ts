import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXTERNAL_EVENT_LIMITS,
  type ExternalEvent,
  localAgentModeDigest,
  localAgentModePolicy,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import { DeltaCoalescer, EventEmitter } from "../../../daemon/events.js";
import { FakeRegistry } from "../../../daemon/fake-driver.js";
import type { DriverEvent, DriverSink } from "../../../daemon/protocol.js";
import { executeRequest } from "../../../daemon/sessions/dispatch.js";
import { SessionStore } from "../../../daemon/sessions/store.js";
import type { SessionContext } from "../../../daemon/sessions/types.js";
import { TreeStore } from "../../../daemon/trees.js";
import { removeDir } from "../helpers.js";

const message = { type: "message", messageId: "first.item", text: "answer" } as const;
const success = {
  type: "turn",
  state: "ended",
  contextWindow: { used: 2, total: 10 },
  replyMessageId: message.messageId,
} as const;
const session = { type: "session", sessionId: "thread" } as const;

async function fixture(
  kind: "codex" | "claude" = "codex",
  resume = false,
  initiator: "agent" | "person" = "person",
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "reply-")));
  const registry = new FakeRegistry();
  const store = new SessionStore(dir);
  const emitter = new EventEmitter({ socketPath: undefined, outboxFile: join(dir, "outbox") });
  const trees = new TreeStore(dir, "placement");
  const ctx: SessionContext = {
    live: new Map(),
    registry,
    store,
    emitter,
    trees,
    home: dir,
    log: vi.fn(),
    deltas: new DeltaCoalescer(() => {}),
    isClosed: () => false,
    dispatchGeneration: () => "generation",
  };
  onTestFinished(() => {
    trees.close();
    ctx.deltas.close();
    removeDir(dir);
  });
  const mode = localAgentModePolicy(kind, initiator).mode;
  const admission: ServiceAdmission = {
    service: "local-agents.agents",
    placementId: "placement",
    treeId: randomUUID(),
    orgId: "org",
    accountId: "owner",
    deviceId: "device",
    conversationId: "c",
    agent: kind,
    initiator,
    root: dir,
    cwd: dir,
    mode,
    modeDigest: localAgentModeDigest(kind, mode),
    action: { kind: "launch", messageId: "m" },
  };
  let sink!: DriverSink;
  const create = registry.create.bind(registry);
  vi.spyOn(registry, "create").mockImplementation((agent, notify) => {
    sink = notify;
    const driver = create(agent, notify);
    driver.start = async (opts) => {
      opts.checkTurn?.();
      notify(session, "m");
    };
    driver.send = async (_text, _interrupt, turn) => {
      turn?.checkTurn?.();
    };
    return driver;
  });
  const sent: ExternalEvent[] = [];
  vi.spyOn(emitter, "emitEvents").mockImplementation(async (_id, events) => {
    sent.push(...events);
  });
  const enqueue = vi.spyOn(emitter, "emitMessage").mockImplementation(async (_id, events) => {
    sent.push(...events);
    return true;
  });
  const journal = vi.spyOn(store, "appendEvents");
  if (resume)
    await store.write({
      conversationId: "c",
      kind,
      mode,
      orgId: "org",
      accountId: "owner",
      deviceId: "device",
      cwd: dir,
      driverSessionId: "thread",
      handled: [],
      pendingTurns: [],
      running: false,
    });
  await executeRequest(
    ctx,
    { op: "start", kind, conversationId: "c", cwd: dir, text: "hello", messageId: "m" },
    admission,
    "generation",
  );
  const live = ctx.live.get("c");
  if (!live) throw Error("missing session");
  await live.chain;
  const finish = async (event: DriverEvent = success) => {
    sink(event, "m");
    await live.chain;
    const terminals = sent.filter((e) => e.type === "external_turn");
    expect(terminals).toHaveLength(1);
    return terminals[0]?.payload;
  };
  return { sink, ctx, live, admission, finish, journal, enqueue, sent };
}

it("projects the exact first fragment IDs on the original terminal only", async () => {
  const { sink, finish, admission, sent, journal, live } = await fixture();
  sink({ ...message, text: `${"a".repeat(EXTERNAL_EVENT_LIMITS.textBytes)}🌳` }, "m");
  sink({ ...message, messageId: "other" }, "m");
  expect(await finish()).toEqual({
    treeId: admission.treeId,
    turnId: "m",
    state: "ended",
    contextWindow: success.contextWindow,
    completedReply: { messageIds: ["first_item", "first_item-1"] },
  });
  expect(sent.map((e) => e.type)).toEqual([
    "external_message",
    "external_message",
    "external_message",
    "external_turn",
  ]);
  expect(JSON.stringify(journal.mock.calls)).not.toContain("completedReply");
  expect(JSON.stringify(live.meta)).not.toContain("first_item");
});

it.each([
  "journal",
  "enqueue",
  "throw",
  "terminal journal",
  "process loss",
  "revocation",
  "collision",
  "duplicate session",
  "duplicate terminal",
  "foreign receipt",
  "foreign message",
  "foreign terminal",
  "missing turn",
  "output limit",
  "other input",
])("keeps the ordinary terminal after %s", async (reason) => {
  const { sink, finish, live, ctx, admission, journal, enqueue } = await fixture();
  if (reason === "journal") journal.mockRejectedValueOnce(Error("disk"));
  if (reason === "enqueue") enqueue.mockResolvedValueOnce(false);
  if (reason === "throw") enqueue.mockRejectedValueOnce(Error("outbox"));
  if (reason === "foreign message") sink({ ...message, messageId: "other" }, "foreign");
  if (reason === "foreign terminal") sink(success, "foreign");
  if (reason === "missing turn") sink(message);
  if (reason === "output limit") sink({ type: "notice", noticeId: "n", code: "output_limit" }, "m");
  sink(message, "m");
  if (reason === "collision") sink({ ...message, messageId: "first_item" }, "m");
  if (reason === "duplicate terminal") sink(success, "m");
  if (reason === "foreign receipt") {
    const receipt = live.meta.handled[0];
    if (receipt && typeof receipt !== "string") receipt.work.treeId = randomUUID();
  }
  if (reason === "duplicate session") sink(session, "m");
  if (reason === "other input")
    await executeRequest(
      ctx,
      { op: "send", text: "next", interrupt: false, conversationId: "c", messageId: "next" },
      { ...admission, action: { kind: "turn", messageId: "next" } },
      "generation",
    );
  if (reason === "terminal journal" || reason === "process loss" || reason === "revocation") {
    await live.chain;
    journal.mockImplementationOnce(async () => {
      if (reason === "terminal journal") throw Error("disk");
      if (reason === "process loss") live.processExited = true;
      if (reason === "revocation") live.revoked = true;
    });
  }
  const payload = await finish();
  expect(payload).toMatchObject({ state: "ended", contextWindow: success.contextWindow });
  expect(payload).not.toHaveProperty("completedReply");
});

it.each([
  "resume",
  "agent",
  "other driver",
  "getter",
  "inherited",
  "cancelled",
  "wrong id",
  "failed",
  "missing proof",
])("declines %s", async (reason) => {
  const { sink, finish } = await fixture(
    reason === "other driver" ? "claude" : "codex",
    reason === "resume",
    reason === "agent" ? "agent" : "person",
  );
  sink(message, "m");
  const event = { ...success };
  const getter = vi.fn(() => message.messageId);
  if (reason === "getter") Object.defineProperty(event, "replyMessageId", { get: getter });
  if (reason === "inherited") Object.setPrototypeOf(event, { replyMessageId: message.messageId });
  if (["inherited", "missing proof"].includes(reason))
    Reflect.deleteProperty(event, "replyMessageId");
  if (reason === "wrong id") Reflect.set(event, "replyMessageId", "first_item");
  if (reason === "cancelled") Reflect.set(event, "cancelled", true);
  if (reason === "failed")
    Object.assign(event, { state: "failed", code: "other", diagnostic: "failure" });
  const payload = await finish(event);
  expect(payload).not.toHaveProperty("completedReply");
  if (reason === "failed")
    expect(payload).toMatchObject({ state: "failed", diagnostic: "failure" });
  expect(getter).not.toHaveBeenCalled();
});

it.each(["journal", "enqueue", "throw"])(
  "cannot reuse the first reply after a later %s gap",
  async (reason) => {
    const { sink, live, journal, enqueue, finish, sent } = await fixture();
    sink(message, "m");
    await live.chain;
    if (reason === "journal") journal.mockRejectedValueOnce(Error("disk"));
    if (reason === "enqueue") enqueue.mockResolvedValueOnce(false);
    if (reason === "throw") enqueue.mockRejectedValueOnce(Error("outbox"));
    sink({ ...message, messageId: "later" }, "m");
    expect(await finish()).not.toHaveProperty("completedReply");
    if (reason === "journal")
      expect(sent.filter((event) => event.type === "external_message")).toHaveLength(2);
  },
);
