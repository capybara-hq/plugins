import { readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { parseExternalEvents } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { RealRegistry } from "../../daemon/drivers/registry.js";
import { EventEmitter } from "../../daemon/events.js";
import { type FakeDriver, FakeRegistry } from "../../daemon/fake-driver.js";
import type { AgentKind, AgentRegistry, Driver, DriverSink } from "../../daemon/protocol.js";
import { SessionStore } from "../../daemon/sessions.js";
import { TreeStore } from "../../daemon/trees.js";
import { fakeMachine } from "./drivers/helpers.js";
import {
  admittedRequest,
  rawRequest,
  removeDir,
  startTestDaemon,
  type TestDaemon,
  turnEnded,
} from "./helpers.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const work = { service: "local-agents.agents", placementId: "placement", treeId: "tree" };
const stop = { kind: "stopTree", ...work };
const start = {
  op: "start",
  conversationId: "c",
  messageId: "m",
  text: "hello",
  kind: "claude",
  cwd: process.cwd(),
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(open).mockReset();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function boot(registry: AgentRegistry = new FakeRegistry()) {
  const d = await startTestDaemon({ registry });
  cleanup.push(async () => {
    await d.stop();
    removeDir(d.stateDir);
  });
  return d;
}
async function terminal(d: TestDaemon, disposition?: string) {
  const body = await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
  expect(body.conversationId).toBe("c");
  expect(body.events).toEqual([
    {
      type: "tree_ended",
      payload: { ...work, reason: "interrupted", ...(disposition && { resume: disposition }) },
    },
  ]);
  expect(parseExternalEvents(body.events)).toEqual(body.events);
}
async function end(d: TestDaemon, disposition?: string) {
  expect(await rawRequest(d.socketPath, undefined, stop)).toEqual(work);
  await terminal(d, disposition);
  expect(await rawRequest(d.socketPath, undefined, stop)).toEqual(work);
  expect(
    d.events.bodies.flatMap((b) => b.events ?? []).filter((e) => e.type === "tree_ended"),
  ).toHaveLength(1);
}

it.each<[AgentKind, Record<string, string>, string?]>([
  ["codex", {}, "attempt"],
  [
    "codex",
    { FAKE_THREAD_FIELDS: JSON.stringify({ ephemeral: true, path: null }) },
    "new_conversation",
  ],
  ["claude", { FAKE_ECHO: "1" }, "attempt"],
  ["claude", {}],
  ["agy", {}, "attempt"],
  ["qwen", {}, "attempt"],
  ["copilot", {}, "attempt"],
  ["kimi", {}, "attempt"],
  ["kimi", { FAKE_ACP: JSON.stringify({ caps: {} }) }],
])(
  "delivers only a confirmed %s restart disposition through the event socket (%j)",
  async (kind, env, disposition) => {
    const machine = fakeMachine([kind], env);
    cleanup.push(async () => machine.remove());
    const d = await boot(new RealRegistry({ env: machine.env, home: machine.dir }));
    expect(
      await admittedRequest(d.socketPath, { ...start, kind, cwd: machine.dir }, work.treeId),
    ).toEqual({ ok: true });
    await d.events.next(turnEnded("c"));
    await end(d, disposition);
  },
);

async function ready(cwd: string | null = process.cwd()) {
  const registry = new FakeRegistry();
  const d = await boot(registry);
  expect(await admittedRequest(d.socketPath, { ...start, cwd }, work.treeId)).toEqual({ ok: true });
  await d.events.next(turnEnded("c"));
  const driver = registry.drivers[0] as FakeDriver & Driver;
  if (!driver.cwd) throw Error("Missing launch directory");
  const proof = { sessionId: "fake-c", cwd: driver.cwd, disposition: "attempt" as const };
  driver.resumeEvidence = () => proof;
  const store = new SessionStore(d.stateDir);
  return { d, driver, registry, proof, store, file: join(store.dir("c"), "meta.json") };
}

it("binds free mode to the admitted device directory", async () => {
  const { d, proof } = await ready(null);
  expect(proof.cwd).toBe(join(d.stateDir, ".capybara", "workspace", "device"));
  await end(d, "attempt");
});

it.each(["missing", "replaced", "invalid", "other owner", "other tree", "cwd", "id", "throw"])(
  "omits the hint but still stops when evidence is %s",
  async (problem) => {
    const { d, driver, proof, store, file } = await ready();
    const stored = await store.read("c");
    if (!stored) throw Error("Missing session");
    if (problem === "missing") unlinkSync(file);
    if (problem === "invalid") writeFileSync(file, "corrupt");
    if (problem === "replaced") await store.write({ ...stored, driverSessionId: "other" });
    if (problem === "other owner") await store.write({ ...stored, accountId: "other" });
    if (problem === "other tree")
      await store.write({
        ...stored,
        handled: [{ messageId: "m", work: { ...work, treeId: "other" } }],
      });
    if (problem === "cwd") proof.cwd = "/other";
    if (problem === "id") proof.sessionId = "other";
    if (problem === "throw")
      driver.resumeEvidence = () => {
        throw Error("driver proof unavailable");
      };
    const stopped = vi.spyOn(driver, "stop");
    await end(d);
    expect(stopped).toHaveBeenCalledOnce();
  },
);

it("freezes the verified hint before notification and replays it after recovery", async () => {
  const { d, driver, file } = await ready();
  const emit = EventEmitter.prototype.emit;
  const spy = vi.spyOn(EventEmitter.prototype, "emit").mockImplementation(async function (
    this: EventEmitter,
    body,
  ) {
    if ("events" in body && body.events.some((e) => e.type === "tree_ended"))
      throw Error("outbox failed");
    return emit.call(this, body);
  });
  expect(await rawRequest(d.socketPath, undefined, stop)).toMatchObject({ ok: false });
  spy.mockRestore();
  driver.resumeEvidence = () => undefined;
  await d.stop();
  unlinkSync(file);
  const dir = join(d.stateDir, "trees");
  const record = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0] as string), "utf8"));
  expect(record).toEqual(
    expect.objectContaining({ stopped: true, processes: [], resume: "attempt" }),
  );
  const next = await startTestDaemon({ stateDir: d.stateDir, registry: new FakeRegistry() });
  cleanup.push(() => next.stop());
  await end(next, "attempt");
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it.each(["failed", "pending"])(
  "does not reuse an idle proof across a %s identity write",
  async (state) => {
    const { d, driver } = await ready();
    const write = SessionStore.prototype.write;
    const gate = deferred();
    const entered = deferred();
    const stopped = deferred();
    vi.spyOn(driver, "stop").mockImplementation(async () => stopped.resolve());
    vi.spyOn(SessionStore.prototype, "write").mockImplementationOnce(async function (
      this: SessionStore,
      next,
    ) {
      entered.resolve();
      if (state === "failed") throw Error("write failed");
      await gate.promise;
      await write.call(this, next);
    });
    (driver as unknown as { sink: DriverSink }).sink({ type: "session", sessionId: "fake-c" });
    await entered.promise;
    const stopping = d.daemon.sessions.control({ kind: "stopTree", ...work });
    await stopped.promise;
    gate.resolve();
    expect(await stopping).toEqual(work);
    await terminal(d);
  },
);

it("checks the exact journal after the driver stops", async () => {
  const { d, driver, file } = await ready();
  vi.spyOn(driver, "stop").mockImplementationOnce(async () => unlinkSync(file));
  await end(d);
});

it("does not promise recovery for a deleted history", async () => {
  const { d } = await ready();
  expect(await admittedRequest(d.socketPath, { op: "delete", conversationId: "c" })).toEqual({
    ok: true,
  });
  await terminal(d);
});

it.each(["verified", "invalid", "unfenced", "unverified"])(
  "settles a %s shutdown journal without deriving a hint from the session",
  async (state) => {
    const { d, driver } = await ready();
    if (state === "unverified") driver.resumeEvidence = () => undefined;
    await d.stop();
    const dir = join(d.stateDir, "trees");
    const file = join(dir, readdirSync(dir)[0] as string);
    const record = JSON.parse(readFileSync(file, "utf8"));
    expect(record.resume).toBe(state === "unverified" ? undefined : "attempt");
    if (state === "invalid")
      writeFileSync(file, JSON.stringify({ ...record, resume: "definitely" }));
    if (state === "unfenced")
      writeFileSync(file, JSON.stringify({ ...record, stopped: false, reason: undefined }));
    const next = await startTestDaemon({ stateDir: d.stateDir, registry: new FakeRegistry() });
    cleanup.push(() => next.stop());
    await end(next, state === "verified" ? "attempt" : undefined);
  },
);

it("does not trust a file replaced while the last snapshot is being compared", async () => {
  const { d, file, store } = await ready();
  const stored = await store.read("c");
  if (!stored) throw Error("Missing session");
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let changed = false;
  vi.mocked(open).mockImplementation(async (path, flags, mode) => {
    const handle = await fs.open(path, flags, mode);
    if (path === file && !changed) {
      changed = true;
      const saved = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(async (buffer) => {
        const result = await saved(buffer);
        await store.write({ ...stored, driverSessionId: "other" });
        return result;
      });
    }
    return handle;
  });
  await end(d);
  expect(changed).toBe(true);
});

it.each(["hold", "fail"])("forgets a completed turn when a later turn enters %s", async (text) => {
  const { d } = await ready();
  const send = { op: "send", conversationId: "c", messageId: "next", text, interrupt: false };
  expect(await admittedRequest(d.socketPath, send)).toEqual({ ok: true });
  if (text === "fail")
    await d.events.next(
      (b) => !!b.events?.some((e) => e.type === "external_turn" && e.payload.state === "failed"),
    );
  await end(d);
});

it("confirms exit and acknowledges stop while the journal check is stalled", async () => {
  const { d, driver, registry } = await ready();
  const gate = deferred();
  const entered = deferred();
  const stopped = vi.spyOn(driver, "stop");
  const confirmed = vi.spyOn(TreeStore.prototype, "confirm");
  const checked = vi.spyOn(SessionStore.prototype, "matches").mockImplementation(async () => {
    entered.resolve();
    await gate.promise;
    return true;
  });
  const stopping = d.daemon.sessions.control({ kind: "stopTree", ...work });
  try {
    await entered.promise;
    expect(stopped).toHaveBeenCalledOnce();
    expect(confirmed).toHaveBeenCalledOnce();
    expect(await stopping).toEqual(work);
    await terminal(d);
    // Timed-out work retains the only slot until it actually completes.
    expect(
      await admittedRequest(d.socketPath, { ...start, conversationId: "other" }, "next"),
    ).toEqual({ ok: true });
    await d.events.next(turnEnded("other"));
    const next = registry.drivers[1] as Driver;
    next.resumeEvidence = () => ({
      sessionId: "fake-other",
      cwd: start.cwd,
      disposition: "attempt",
    });
    expect(await rawRequest(d.socketPath, undefined, { ...stop, treeId: "next" })).toEqual({
      ...work,
      treeId: "next",
    });
    expect(checked).toHaveBeenCalledOnce();
  } finally {
    gate.resolve();
    await stopping;
  }
  expect(await rawRequest(d.socketPath, undefined, stop)).toEqual(work);
  await d.events.next(
    (b) => b.conversationId === "other" && !!b.events?.some((e) => e.type === "tree_ended"),
  );
  expect(
    d.events.bodies
      .flatMap((b) => b.events ?? [])
      .filter((e) => e.type === "tree_ended")
      .map((e) => e.payload),
  ).toEqual([
    { ...work, reason: "interrupted" },
    { ...work, treeId: "next", reason: "interrupted" },
  ]);
});
