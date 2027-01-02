import { randomUUID } from "node:crypto";
import { statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  localAgentModeDigest,
  localAgentModePolicy,
  parseExternalEvents,
  parseServiceRequestEnvelope,
  SERVICE_DISPATCH_GENERATION_FILE,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { modeChoices } from "../../daemon/drivers/modes.js";
import { uniqueOptions } from "../../daemon/events.js";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import { parseRequest } from "../../daemon/main.js";
import { TreeStore } from "../../daemon/trees.js";
import {
  rawRequest,
  reconnect,
  removeDir,
  startTestDaemon,
  type TestDaemon,
  turnEnded,
} from "./helpers.js";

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
  modeDigest: localAgentModeDigest(over.agent ?? "claude", over.mode ?? "manual"),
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
const marker = () => join(d.stateDir, SERVICE_DISPATCH_GENERATION_FILE);

it.each([
  ["claude", ["manual", "acceptEdits", "auto", "plan"], "bypassPermissions"],
  ["codex", ["read-only", "default", "untrusted"], "full-access"],
  ["agy", ["default", "accept-edits", "auto", "plan"], "yolo"],
] as const)(
  "checks every supported %s mode against the authenticated initiator",
  async (agent, safe, elevated) => {
    const modes = modeChoices(agent);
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
    frame({ modeDigest: "0".repeat(64) }),
    frame({ mode: "plan" }),
  ])
    expect(await call(start, a)).toMatchObject({ ok: false });
  for (const a of [
    { ...frame({ initiator: "agent" }), deadline: {} },
    frame({ action: { kind: "set-mode", messageId: "m" } }),
    frame({
      initiator: "agent",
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
    { initiator: "agent" },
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
  expect(await call(start, a)).toMatchObject({ ok: false });
  const startsAfterStop = registry.drivers.length;
  expect(startsAfterStop).toBe(0);
  expect(await call(start, frame())).toEqual({ ok: true });
});

it("keeps running work while offline and accepts a fresh admission after reconnect", async () => {
  const a = frame({ initiator: "agent", mode: "auto" });
  expect(await call({ ...start, mode: a.mode, text: "hold" }, a)).toEqual({ ok: true });
  const driver = registry.drivers[0];
  if (!driver) throw Error("missing driver");
  const stop = vi.spyOn(driver, "stop");
  unlinkSync(marker());
  expect(await call(send, { ...a, action: turn })).toMatchObject({ ok: false });
  expect(stop).not.toHaveBeenCalled();
  registry.release();
  await d.events.next(turnEnded("c"));
  reconnect(d);
  expect(await call(send, { ...a, action: turn })).toEqual({ ok: true });
  expect(driver.sent).toEqual(["hold", "next"]);
  unlinkSync(marker());
  expect(await control({ kind: "stopTree", ...work(a) })).toEqual(work(a));
  expect(stop).toHaveBeenCalledOnce();
});

it.each(["missing", "rotated", "malformed", "lifeline closed"])(
  "refuses a gated launch with a %s dispatch generation",
  async (change) => {
    const a = frame();
    let release!: () => void;
    registry.startGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = call(start, a);
    try {
      await vi.waitFor(() => expect(registry.drivers).toHaveLength(1));
      if (change === "lifeline closed") {
        d.daemon.sessions.invalidateDispatch();
        reconnect(d);
        expect(d.daemon.sessions.dispatchGeneration()).toBeUndefined();
      } else if (change === "missing") unlinkSync(marker());
      else writeFileSync(marker(), change === "rotated" ? randomUUID() : "malformed");
    } finally {
      release();
    }
    expect(await pending).toMatchObject({ ok: false });
    expect(registry.drivers[0]?.sent).toEqual([]);
  },
);

it("binds answers to the exact option, decision, live tree and current turn", async () => {
  const a = frame();
  expect(await call({ ...start, text: "ask" }, a)).toEqual({ ok: true });
  const b = await d.events.next((b) => !!b.events?.some((e) => e.type === "external_request"));
  const payload = b.events?.find((e) => e.type === "external_request")?.payload;
  expect(payload).toMatchObject({ turnId: "m", treeId: a.treeId });
  const requestId = String(payload?.requestId);
  const review = payload?.review as { complete?: boolean; digest?: string } | undefined;
  const digest = review?.complete ? review.digest : undefined;
  const req = {
    op: "answer",
    conversationId: "c",
    requestId,
    optionId: "allow",
    digest,
    expiresAt: Date.now() + 60_000,
  };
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

it("rejects a buffered launch after reconnect", async () => {
  const a = frame();
  const stale = reconnect(d);
  reconnect(d);
  expect(await rawRequest(d.socketPath, start, a, undefined, stale)).toMatchObject({ ok: false });
  expect(registry.drivers).toHaveLength(0);
  expect(await call(start, a)).toEqual({ ok: true });
});

it("requires a valid generation before claiming a launch", async () => {
  const a = frame();
  for (const value of ["", "invalid", `${randomUUID()}\n`]) {
    writeFileSync(marker(), value);
    expect(await call(start, a)).toMatchObject({ ok: false });
  }
  expect(registry.drivers).toHaveLength(0);
  reconnect(d);
  expect(await call(start, a)).toEqual({ ok: true });
});

it("accepts only an exact owner denial over IM on a live delegated tree", async () => {
  const a = frame({ initiator: "agent" });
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
  const stale = reconnect(d);
  unlinkSync(marker());
  expect(await call(req, owner)).toMatchObject({ ok: false });
  reconnect(d);
  expect(await rawRequest(d.socketPath, req, owner, undefined, stale)).toMatchObject({ ok: false });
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

it("deduplicates a handled turn after reconnect, and a handled launch after stop", async () => {
  const a = frame({ initiator: "agent" });
  const launch = { ...start, mode: a.mode };
  expect(await call(launch, a)).toEqual({ ok: true });
  expect(await call(send, { ...a, action: turn })).toEqual({ ok: true });
  reconnect(d);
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
    { treeId: a.treeId, turnId: "m", state: "failed", code: "start_failed" },
  ]);
});

it("keeps a still-running turn open when a later turn fails first", async () => {
  const a = frame();
  expect(await call({ ...start, text: "hold first" }, a)).toEqual({ ok: true });
  expect(await call({ ...send, text: "fail now" }, { ...a, action: turn })).toEqual({ ok: true });
  await d.events.next((b) => !!b.events?.some((e) => e.type === "external_turn"));
  expect(terminalTurns()).toEqual([
    { treeId: a.treeId, turnId: "n", state: "failed", code: "other" },
  ]);
  expect(d.events.bodies.some((b) => b.state === "idle")).toBe(false);
  registry.release();
  await d.events.next(turnEnded("c"));
  expect(terminalTurns()).toEqual([
    { treeId: a.treeId, turnId: "n", state: "failed", code: "other" },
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
  expect(terminalTurns()).toEqual([
    { treeId: a.treeId, turnId: "m", state: "failed", code: "stopped" },
  ]);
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
    { treeId: a.treeId, turnId: "n", state: "failed", code: "other" },
  ]);
  registry.release();
  await d.events.next(turnEnded("c"));
  expect(terminalTurns()[1]).toEqual({ state: "ended", treeId: a.treeId, turnId: "m" });
});

it.each(["stopped", "turn_ended"] as const)("closes unanswered requests as %s", async (reason) => {
  const create = vi.spyOn(registry, "create");
  const a = frame();
  expect(await call({ ...start, text: "ask" }, a)).toEqual({ ok: true });
  const waiting = await d.events.next(
    (b) => !!b.events?.some((e) => e.type === "external_request"),
  );
  const requestId = waiting.events?.find((e) => e.type === "external_request")?.payload.requestId;
  if (reason === "stopped")
    expect(await control({ kind: "stopTree", ...work(a) })).toEqual(work(a));
  else create.mock.calls[0]?.[1]({ type: "turn", state: "ended" }, "m");
  const closed = await d.events.next(
    (b) => !!b.events?.some((e) => e.type === "external_request_closed"),
  );
  expect(closed.events?.[0]?.payload).toEqual({ requestId, reason });
  expect(parseExternalEvents(closed.events)).toEqual(closed.events);
});

it("samples only live trees in the selected placement, without dispatch or recovery", async () => {
  const a = frame();
  const sessions = d.daemon.sessions;
  const ids = new Set([a.treeId]);
  expect(sessions.observe(a.placementId, ids).size).toBe(0);
  expect(await call({ ...start, text: "hold" }, a)).toEqual({ ok: true });
  const driver = registry.drivers[0];
  if (!driver) throw Error("Missing driver");
  expect(sessions.observe(a.placementId, ids).size).toBe(0);
  const observe = vi.fn(() => "running" as const);
  Object.assign(driver, { observe });
  const verified = new Set(["claude"] as const);
  expect(sessions.observe(a.placementId, ids).size).toBe(0);
  expect(sessions.observe(a.placementId, ids, new Set(["codex"])).size).toBe(0);
  expect(sessions.observe("other", ids, verified).size).toBe(0);
  expect(sessions.observe(a.placementId, new Set(["other"]), verified).size).toBe(0);
  expect(observe).not.toHaveBeenCalled();
  expect(sessions.observe(a.placementId, ids, verified)).toEqual(new Map([[a.treeId, "running"]]));
  const stop = sessions.control({ kind: "stopTree", ...work(a) });
  expect(sessions.observe(a.placementId, ids, verified).size).toBe(0);
  await stop;
  expect(observe).toHaveBeenCalledOnce();
});
