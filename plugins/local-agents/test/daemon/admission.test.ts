import { randomUUID } from "node:crypto";
import { statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  localAgentModePolicy,
  parseExternalEvents,
  parseServiceRequestEnvelope,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AGY_MODES } from "../../daemon/drivers/agy.js";
import { CLAUDE_MODES } from "../../daemon/drivers/claude.js";
import { CODEX_MODES } from "../../daemon/drivers/codex.js";
import { uniqueOptions } from "../../daemon/events.js";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import { parseRequest } from "../../daemon/main.js";
import { Expiry, TreeStore } from "../../daemon/trees.js";
import { rawRequest, removeDir, startTestDaemon, type TestDaemon, turnEnded } from "./helpers.js";

let d: TestDaemon;
let registry: FakeRegistry;
beforeEach(async () => {
  registry = new FakeRegistry();
  d = await startTestDaemon({ registry });
});
afterEach(async () => {
  await d.stop();
  removeDir(d.stateDir);
});
const frame = (over: Partial<ServiceAdmission> = {}): ServiceAdmission => ({
  service: "local-agents.agents",
  placementId: "placement",
  treeId: randomUUID(),
  orgId: "org",
  accountId: "owner",
  deviceId: "device",
  conversationId: "c",
  agent: "claude",
  initiator: "person",
  root: process.cwd(),
  cwd: process.cwd(),
  mode: "manual",
  action: { kind: "launch", messageId: "m" },
  ...over,
});
const start = {
  op: "start",
  kind: "claude",
  conversationId: "c",
  cwd: process.cwd(),
  text: "hello",
  messageId: "m",
};
const send = { op: "send", conversationId: "c", text: "next", messageId: "n", interrupt: false };
const turn = { kind: "turn", messageId: "n" } as const;
const call = (req: unknown, a?: unknown) => rawRequest(d.socketPath, req, a);
const control = (value: unknown) => rawRequest(d.socketPath, undefined, value);
const work = (a: ServiceAdmission) => ({
  service: a.service,
  placementId: a.placementId,
  treeId: a.treeId,
});
const deadline = (ms = 60000, revision = 1) => ({
  revision,
  lineageId: "grant",
  expiresAt: Date.now() + ms,
  remainingMs: ms,
});

it.each([
  ["claude", ["manual", "acceptEdits", "auto", "plan"], "bypassPermissions"],
  ["codex", ["read-only", "default", "untrusted"], "full-access"],
  ["agy", ["default", "accept-edits", "auto", "plan"], "yolo"],
] as const)(
  "checks every supported %s mode against the authenticated initiator",
  async (agent, safe, elevated) => {
    const modes = { claude: CLAUDE_MODES, codex: CODEX_MODES, agy: AGY_MODES }[agent];
    expect(modes.map((m) => m.id).sort()).toEqual([...safe, elevated].sort());
    expect(localAgentModePolicy(agent, "person").mode).toBe(safe[0]);
    expect(localAgentModePolicy(agent, "agent").mode).toBe(elevated);
    for (const mode of [...safe, elevated]) {
      for (const initiator of ["person", "agent"] as const) {
        expect(localAgentModePolicy(agent, initiator, mode)).toMatchObject({
          requiresGrant: initiator === "agent",
          elevated: mode === elevated,
        });
        const a = frame({
          agent,
          mode,
          initiator,
          conversationId: randomUUID(),
          ...(initiator === "agent" && { deadline: deadline() }),
        });
        expect(
          await call({ ...start, kind: agent, mode, conversationId: a.conversationId }, a),
        ).toEqual({ ok: true });
      }
    }
  },
);

it("rejects unadmitted, stale and mismatched calls before creating a driver", async () => {
  for (const extra of [
    { initiator: "person" },
    { approvals: [] },
    { admission: frame() },
    { proof: {} },
    { op: "set-mode" },
  ])
    expect(
      typeof parseRequest(new TextEncoder().encode(JSON.stringify({ ...start, ...extra }))),
    ).toBe("string");
  for (const a of [
    undefined,
    frame({ agent: "agy", mode: "default" }),
    frame({ action: turn }),
    frame({ conversationId: "other" }),
    frame({ mode: "plan" }),
  ])
    expect(await call(start, a)).toMatchObject({ ok: false });
  for (const a of [
    frame({ initiator: "agent" }),
    frame({ action: { kind: "set-mode", messageId: "m" } }),
    frame({
      initiator: "agent",
      deadline: deadline(),
      action: { kind: "set-mode", messageId: "m" },
    }),
  ])
    expect(await call(start, a)).toMatchObject({ ok: false, error: "Invalid service envelope." });
  expect(registry.drivers).toHaveLength(0);
});

it("never lends a person yolo tree to an agent even with a different live grant", async () => {
  const a = frame({ mode: "bypassPermissions" });
  expect(await call({ ...start, mode: a.mode }, a)).toEqual({ ok: true });
  for (const extra of [
    { initiator: "agent", deadline: deadline() },
    { accountId: "other" },
    { placementId: "other" },
    { deviceId: "other" },
    { treeId: "other" },
    { mode: "plan" },
    { root: "/" },
  ]) {
    expect(await call(send, { ...a, ...extra, action: turn })).toMatchObject({ ok: false });
  }
  expect(registry.drivers[0]?.sent).toEqual(["hello"]);
});

it("fences even an unseen tree across restarts and echoes repeated stops", async () => {
  const a = frame();
  const stop = { kind: "stopTree", ...work(a) };
  expect(await control(stop)).toEqual(work(a));
  const stateDir = d.stateDir;
  await d.stop();
  d = await startTestDaemon({ stateDir, registry });
  expect(await control(stop)).toEqual(work(a));
  expect(await call(start, a)).toMatchObject({ ok: false });
  expect(await call(start, frame())).toEqual({ ok: true });
});

it("refreshes only a live matching lineage and checks delegated turns against the installed revision", async () => {
  const a = frame({ initiator: "agent", deadline: deadline(), mode: "auto" });
  expect(await call({ ...start, mode: a.mode }, a)).toEqual({ ok: true });
  const next = deadline(90000, 2);
  const refresh = { kind: "refreshDeadline", work: work(a), deadline: next };
  expect(await call(send, { ...a, action: turn, deadline: next })).toMatchObject({ ok: false });
  expect(await control({ ...refresh, deadline: { ...next, lineageId: "other" } })).toMatchObject({
    ok: false,
  });
  for (let i = 0; i < 2; i++)
    expect(await control(refresh)).toEqual({ work: work(a), lineageId: "grant", revision: 2 });
  expect(await call(send, { ...a, action: turn })).toMatchObject({ ok: false });
  expect(await call(send, { ...a, action: turn, deadline: next })).toEqual({ ok: true });
  expect(
    await call(
      { ...send, messageId: "p" },
      { ...a, initiator: "person", action: { ...turn, messageId: "p" }, deadline: next },
    ),
  ).toEqual({ ok: true });
  expect(registry.drivers).toHaveLength(1);
  expect(await control({ kind: "stopTree", ...work(a) })).toEqual(work(a));
  expect(await control(refresh)).toMatchObject({ ok: false });
});

it("expires offline and only resumes under a new explicit launch", async () => {
  const grant = deadline();
  const a = frame({ initiator: "agent", mode: "auto", deadline: grant });
  expect(await call({ ...start, mode: a.mode }, a)).toEqual({ ok: true });
  await d.events.next(turnEnded("c"));
  const driver = registry.drivers[0];
  if (!driver) throw Error("missing driver");
  const stop = vi.spyOn(driver, "stop");
  // Advance only after the turn and spy are ready. A busy worker can otherwise
  // miss the stop while the initial idle event is still crossing the socket.
  const wall = vi.spyOn(Date, "now").mockReturnValue(grant.expiresAt);
  try {
    const terminal = await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
    expect(stop).toHaveBeenCalledOnce();
    expect(terminal.events).toEqual([
      { type: "tree_ended", payload: { ...work(a), reason: "expired" } },
    ]);
  } finally {
    wall.mockRestore();
  }
  expect(await call(send, { ...a, action: turn })).toMatchObject({ ok: false });
  expect(await call(send, frame({ action: { kind: "launch", messageId: "n" } }))).toEqual({
    ok: true,
  });
  expect(registry.drivers).toHaveLength(2);
});

it("binds answers to the exact option, decision, live tree and current turn", async () => {
  const a = frame();
  expect(await call({ ...start, text: "ask" }, a)).toEqual({ ok: true });
  const b = await d.events.next((b) => !!b.events?.some((e) => e.type === "external_request"));
  const payload = b.events?.find((e) => e.type === "external_request")?.payload;
  expect(payload).toMatchObject({ turnId: "m", treeId: a.treeId });
  const requestId = String(payload?.requestId);
  const req = { op: "answer", conversationId: "c", requestId, optionId: "allow" };
  const action = {
    kind: "answer",
    turnId: "m",
    requestId,
    optionId: "allow",
    decision: "allow",
    route: "web",
  };
  for (const extra of [
    { turnId: "n" },
    { optionId: "deny" },
    { requestId: "other" },
    { decision: "deny" },
  ])
    expect(await call(req, { ...a, action: { ...action, ...extra } })).toMatchObject({ ok: false });
  expect(await call(req, { ...a, action: { ...action, route: "im" } })).toMatchObject({
    ok: false,
  });
  expect(await call(req, { ...a, action })).toEqual({ ok: true });
  await d.events.next(turnEnded("c"));
  expect(await call(req, { ...a, action })).toMatchObject({ ok: false, code: "request_closed" });
});

it("uses the earlier clock even after wall clock rollback and delayed dispatch", () => {
  const wall = vi.spyOn(Date, "now").mockReturnValue(10000);
  const mono = vi.spyOn(performance, "now").mockReturnValue(250);
  try {
    const budget = new Expiry(deadline(1000), 100);
    expect(budget.left()).toBe(850);
    wall.mockReturnValue(10999);
    expect(budget.left()).toBe(1);
    wall.mockReturnValue(9000);
    mono.mockReturnValue(1100);
    expect(() => budget.check()).toThrow(/expired/);
    expect(() => new Expiry(deadline(1000), 100)).toThrow(/expired/);
  } finally {
    wall.mockRestore();
    mono.mockRestore();
  }
});

it("does not extend a delegated tree on replay or a person turn", async () => {
  const a = frame({ initiator: "agent", deadline: deadline() });
  expect(await call({ ...start, mode: a.mode }, a)).toEqual({ ok: true });
  const refresh = { kind: "refreshDeadline", work: work(a), deadline: deadline(90000, 2) };
  expect(await control(refresh)).toMatchObject({ revision: 2 });
  expect(await control({ ...refresh, deadline: a.deadline })).toMatchObject({ ok: false });
  expect(
    await control({
      ...refresh,
      deadline: { ...refresh.deadline, expiresAt: refresh.deadline.expiresAt + 1 },
    }),
  ).toMatchObject({ ok: false });
  expect(await call(send)).toMatchObject({ ok: false });
  expect(
    await call(send, { ...a, initiator: "person", deadline: undefined, action: turn }),
  ).toMatchObject({ ok: false });
  expect(await control({ kind: "stopTree", ...work(a) })).toEqual(work(a));
  expect(await call({ ...start, mode: a.mode }, a)).toEqual({ ok: true });
});

it("accepts only an exact owner denial over IM on a live delegated tree", async () => {
  const a = frame({ initiator: "agent", deadline: deadline() });
  expect(await call({ ...start, mode: a.mode, text: "ask" }, a)).toEqual({ ok: true });
  const b = await d.events.next((b) => !!b.events?.some((e) => e.type === "external_request"));
  const requestId = String(b.events?.find((e) => e.type === "external_request")?.payload.requestId);
  const req = { op: "answer", conversationId: "c", requestId, optionId: "deny" };
  const action = {
    kind: "answer",
    requestId,
    turnId: "m",
    optionId: "deny",
    decision: "deny",
    route: "im",
  };
  const owner = { ...a, initiator: "person", action };
  expect(await call(req)).toMatchObject({ ok: false });
  expect(await call(req, { ...a, action })).toMatchObject({ ok: false });
  expect(await call(req, { ...owner, treeId: "different" })).toMatchObject({ ok: false });
  expect(await call(req, { ...owner, deadline: undefined })).toMatchObject({ ok: false });
  expect(await call(req, owner)).toEqual({ ok: true });
  await d.events.next(turnEnded("c"));
});

it("stops even when the fence write fails and withholds the echo until a durable retry", async () => {
  const a = frame();
  expect(await call(start, a)).toEqual({ ok: true });
  const driver = registry.drivers[0];
  if (!driver) throw Error("missing driver");
  const stop = vi.spyOn(driver, "stop");
  const controlFrame = { kind: "stopTree", ...work(a) };
  const fence = vi.spyOn(TreeStore.prototype, "fence").mockImplementationOnce(() => {
    throw Error("write failed");
  });
  try {
    expect(await control(controlFrame)).toMatchObject({ ok: false });
    expect(stop).toHaveBeenCalled();
    expect(await call(send, { ...a, action: turn })).toMatchObject({ ok: false });
    expect(await control(controlFrame)).toEqual(work(a));
  } finally {
    fence.mockRestore();
  }
});

it("fences a launch waiting inside the driver before the first delivery", async () => {
  const a = frame();
  let release!: () => void;
  registry.startGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const launching = call(start, a);
  try {
    await vi.waitFor(() => expect(registry.drivers).toHaveLength(1));
    const driver = registry.drivers[0];
    if (!driver) throw Error("missing driver");
    const stop = vi.spyOn(driver, "stop");
    const stopping = control({ kind: "stopTree", ...work(a) });
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    release();
    expect(await launching).toMatchObject({ ok: false });
    expect(await stopping).toEqual(work(a));
    expect(driver.sent).toEqual([]);
  } finally {
    release();
  }
});

it("keeps an exact refusal when the request exceeds the option limit", () => {
  const refusal = { id: "no", decision: "deny" };
  const options = uniqueOptions([
    ...Array.from({ length: 10 }, (_, i) => ({ id: String(i), decision: "allow" })),
    refusal,
  ]);
  expect(options).toHaveLength(8);
  expect(options).toContain(refusal);
});

it("fences a free workspace launch rejected at a symlink and protects the socket", async () => {
  expect(statSync(d.socketPath).mode & 0o777).toBe(0o600);
  symlinkSync(process.cwd(), join(d.stateDir, ".capybara"));
  const path = "~/.capybara/workspace/device";
  const a = frame({ root: path, cwd: path });
  expect(await call({ ...start, cwd: null }, a)).toMatchObject({ ok: false });
  expect(await call(start, { ...a, root: start.cwd, cwd: start.cwd })).toMatchObject({ ok: false });
  expect(registry.drivers).toHaveLength(0);
});

it("deduplicates a handled turn after renewal, and a handled launch after stop", async () => {
  const a = frame({ initiator: "agent", deadline: deadline() });
  const launch = { ...start, mode: a.mode };
  expect(await call(launch, a)).toEqual({ ok: true });
  expect(await call(send, { ...a, action: turn })).toEqual({ ok: true });
  await control({ kind: "refreshDeadline", work: work(a), deadline: deadline(90000, 2) });
  expect(await call(send, { ...a, action: turn })).toEqual({ ok: true });
  await control({ kind: "stopTree", ...work(a) });
  expect(await call(launch, a)).toEqual({ ok: true });
  expect(registry.drivers[0]?.sent).toEqual(["hello", "next"]);
  expect(
    await call(
      { ...send, messageId: "unseen" },
      { ...a, action: { kind: "turn", messageId: "unseen" } },
    ),
  ).toMatchObject({ ok: false, code: "tree_gone" });
});

it("automatically retries an unconfirmed stop without a new control", async () => {
  const a = frame();
  expect(await call(start, a)).toEqual({ ok: true });
  const spy = vi.spyOn(TreeStore.prototype, "confirm").mockRejectedValueOnce(Error("unavailable"));
  try {
    expect(await control({ kind: "stopTree", ...work(a) })).toMatchObject({ ok: false });
    await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await call(send, { ...a, action: turn })).toMatchObject({
      ok: false,
      code: "tree_gone",
    });
  } finally {
    spy.mockRestore();
  }
});

it("reports stale turns and answers as tree_gone with a live successor or failed stop", async () => {
  const a = frame();
  expect(await call(start, a)).toEqual({ ok: true });
  await d.events.next(turnEnded("c"));
  const expired = async () => {
    expect(await call(send, { ...a, action: turn })).toMatchObject({
      ok: false,
      code: "tree_gone",
    });
    const action = {
      kind: "answer",
      turnId: "m",
      requestId: "r",
      optionId: "deny",
      decision: "deny",
      route: "web",
    };
    expect(
      await call(
        { op: "answer", conversationId: "c", requestId: "r", optionId: "deny" },
        { ...a, action },
      ),
    ).toMatchObject({ ok: false, code: "tree_gone" });
  };
  const spy = vi.spyOn(TreeStore.prototype, "confirm").mockRejectedValue(Error("unconfirmed"));
  try {
    expect(await control({ kind: "stopTree", ...work(a) })).toMatchObject({ ok: false });
    // An acknowledgement can be lost before reconciliation starts.
    expect(await call(start, a)).toEqual({ ok: true });
    expect(
      await call(
        { ...send, messageId: "fresh" },
        frame({ action: { kind: "launch", messageId: "fresh" } }),
      ),
    ).toMatchObject({ ok: false, code: "service_restarting", reason: "reconciliation_pending" });
    expect(registry.drivers).toHaveLength(1);
    await expired();
  } finally {
    spy.mockRestore();
  }
  expect(await control({ kind: "stopTree", ...work(a) })).toEqual(work(a));
  const next = frame({ action: { kind: "launch", messageId: "replacement" } });
  expect(await call({ ...send, messageId: "replacement" }, next)).toEqual({ ok: true });
  await expired();
  expect(registry.drivers[1]?.sent).toEqual(["next"]);
});

it("rejects network routes before any host operation, with or without admission", async () => {
  const route = { conversationId: "c", scopeId: randomUUID() };
  expect(
    parseServiceRequestEnvelope(
      new TextEncoder().encode(JSON.stringify({ kind: "request", route })),
    ),
  ).toEqual({ kind: "request", route });
  const detect = vi.spyOn(registry, "detect");
  const usage = vi.spyOn(registry, "usage");
  const handle = vi.spyOn(d.daemon.sessions, "handle");
  for (const admission of [undefined, frame()]) {
    for (const body of [
      start,
      send,
      { op: "detect" },
      { op: "usage", kind: "claude" },
      { op: "stop", conversationId: "c" },
      { op: "delete", conversationId: "c" },
    ]) {
      expect(await rawRequest(d.socketPath, body, admission, route)).toEqual({
        ok: false,
        error: "Invalid service envelope.",
      });
    }
  }
  expect(handle).not.toHaveBeenCalled();
  expect(detect).not.toHaveBeenCalled();
  expect(usage).not.toHaveBeenCalled();
  expect(registry.drivers).toHaveLength(0);
  expect(d.events.bodies).toEqual([]);
});

function terminalTurns() {
  const raw = d.events.bodies
    .flatMap((b) => b.events ?? [])
    .filter((e) => e.type === "external_turn");
  expect(parseExternalEvents(raw)).toEqual(raw);
  return raw.map((e) => e.payload);
}

it("binds a refused driver start to the admitted message and tree", async () => {
  const a = frame();
  registry.failNextStart = true;
  expect(await call(start, a)).toMatchObject({ ok: false, reported: true });
  await d.events.next(turnEnded("c"));
  expect(terminalTurns()).toEqual([
    { treeId: a.treeId, turnId: "m", state: "failed", error: "The fake agent could not start." },
  ]);
});

it("keeps a still-running turn open when a later turn fails first", async () => {
  const a = frame();
  expect(await call({ ...start, text: "hold first" }, a)).toEqual({ ok: true });
  expect(await call({ ...send, text: "fail now" }, { ...a, action: turn })).toEqual({ ok: true });
  await d.events.next((b) => !!b.events?.some((e) => e.type === "external_turn"));
  expect(terminalTurns()).toEqual([
    { treeId: a.treeId, turnId: "n", state: "failed", error: "The fake agent failed." },
  ]);
  expect(d.events.bodies.some((b) => b.state === "idle")).toBe(false);
  registry.release();
  await d.events.next(turnEnded("c"));
  expect(terminalTurns()).toEqual([
    { treeId: a.treeId, turnId: "n", state: "failed", error: "The fake agent failed." },
    { treeId: a.treeId, turnId: "m", state: "ended" },
  ]);
});

it("uses the request's exact admission identity for a cancelled turn", async () => {
  const a = frame();
  expect(await call({ ...start, text: "ask first" }, a)).toEqual({ ok: true });
  const waiting = await d.events.next(
    (b) => !!b.events?.some((e) => e.type === "external_request"),
  );
  expect(waiting.events?.[0]?.payload).toMatchObject({ treeId: a.treeId, turnId: "m" });
  expect(await call({ op: "stop", conversationId: "c" })).toEqual({ ok: true });
  await d.events.next(turnEnded("c"));
  expect(terminalTurns()).toEqual([{ treeId: a.treeId, turnId: "m", state: "ended" }]);
});

it("keeps a send failure distinct from the active turn", async () => {
  const a = frame();
  expect(await call({ ...start, text: "hold initial" }, a)).toEqual({ ok: true });
  const driver = registry.drivers[0];
  if (!driver) throw Error("No driver.");
  vi.spyOn(driver, "send").mockRejectedValueOnce(Error("dispatch failed"));
  expect(await call(send, { ...a, action: turn })).toMatchObject({ ok: false, reported: true });
  await d.events.next((b) => !!b.events?.some((e) => e.type === "external_turn"));
  expect(terminalTurns()).toEqual([
    { treeId: a.treeId, turnId: "n", state: "failed", error: "dispatch failed" },
  ]);
  registry.release();
  await d.events.next(turnEnded("c"));
  expect(terminalTurns()[1]).toEqual({ state: "ended", treeId: a.treeId, turnId: "m" });
});
