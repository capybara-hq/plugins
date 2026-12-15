import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOCAL_AGENT_PLACEMENT_TREE_LIMIT,
  localAgentModeDigest,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import { TreeStore } from "../../daemon/trees.js";
import { rawRequest, removeDir, startTestDaemon, type TestDaemon } from "./helpers.js";

let stateDir: string;
let daemon: TestDaemon | undefined;
let registry: FakeRegistry;
beforeEach(() => {
  stateDir = realpathSync(mkdtempSync(join(tmpdir(), "placement-")));
  registry = new FakeRegistry();
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  removeDir(stateDir);
});
const work = (placementId: string, treeId: string) =>
  ({ service: "local-agents.agents", placementId, treeId }) as const;
const admission = (p: string, t: string): ServiceAdmission => ({
  ...work(p, t),
  accountId: "a",
  deviceId: "d",
  orgId: "o",
  conversationId: t,
  initiator: "person",
  root: stateDir,
  cwd: stateDir,
  agent: "claude",
  mode: "manual",
  modeDigest: localAgentModeDigest("claude", "manual"),
  action: { kind: "launch", messageId: "m" },
});
const start = (d: TestDaemon, p: string, t: string, conversationId = t, messageId = "m") =>
  rawRequest(
    d.socketPath,
    { op: "start", conversationId, messageId, kind: "claude", cwd: stateDir, text: "hi" },
    { ...admission(p, t), conversationId, action: { kind: "launch", messageId } },
  );
const stop = (d: TestDaemon, p: string, t: string) =>
  rawRequest(d.socketPath, undefined, { kind: "stopTree", ...work(p, t) });
const digest = (id: string) => createHash("sha256").update(id, "utf8").digest("hex");
const receiptRoot = () => join(stateDir, ".cap-tree-stops");
const receiptDir = (p: string) => join(receiptRoot(), digest(p));
const receiptPath = (p: string, t: string) => join(receiptDir(p), digest(t));
function expectReceipt(p: string, t: string) {
  expect(readFileSync(receiptPath(p, t))).toEqual(Buffer.from(JSON.stringify(work(p, t)), "utf8"));
  for (const dir of [receiptRoot(), receiptDir(p)]) expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(receiptPath(p, t)).mode & 0o777).toBe(0o600);
}
const boot = async (placementId?: string) => {
  await daemon?.stop();
  daemon = await startTestDaemon({ stateDir, registry, placementId });
  return daemon;
};
const reconciling = { ok: false, code: "service_restarting", reason: "reconciliation_pending" };
const files = () => readdirSync(join(stateDir, "trees"));
it("never takes placement from request bytes and retires only the prior bucket", async () => {
  let d = await boot();
  expect(await start(d, "fake", "x")).toMatchObject({ ok: false });
  expect(await stop(d, "fake", "x")).toMatchObject({ ok: false });
  for (let i = 1; i <= 6; i++) {
    const p = String(i);
    d = await boot(p);
    expect(await start(d, String(i - 1), "late")).toMatchObject({ ok: false });
    expect(await stop(d, String(i - 1), "late")).toMatchObject({ ok: false });
    expect(await stop(d, p, "unseen")).toEqual(work(p, "unseen"));
    expect(await start(d, p, "unseen")).toMatchObject({ ok: false });
    expect(await start(d, p, `tree${i}`)).toEqual({ ok: true });
    expect(files()).toHaveLength(2);
  }
});
it("uses the SDK placement limit and a separate 4096-entry cleanup budget", () => {
  const store = new TreeStore(stateDir, "p");
  expect(LOCAL_AGENT_PLACEMENT_TREE_LIMIT).toBe(4096);
  expect(store.placementLimit).toBe(LOCAL_AGENT_PLACEMENT_TREE_LIMIT);
  expect(store.cleanupLimit).toBe(4096);
});

it("reserves the last slot once, seals durably and still acknowledges cleanup", async ({
  onTestFinished,
}) => {
  const limit = 8;
  const capacity = vi.spyOn(TreeStore.prototype, "placementLimit", "get").mockReturnValue(limit);
  onTestFinished(() => {
    capacity.mockRestore();
  });
  let d = await boot("p");
  for (let n = 1; n < limit; n++) {
    const id = `reserved-${n}`;
    expect(await stop(d, "p", id)).toEqual(work("p", id));
  }
  expect(files()).toHaveLength(limit - 1);
  const results = await Promise.all([start(d, "p", "lastA"), start(d, "p", "lastB")]);
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  const id = results[0]?.ok ? "lastA" : "lastB";
  expect(registry.drivers).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(stateDir, "placement.json"), "utf8")).sealed).toBe(true);
  expect(await start(d, "p", "overflow")).toMatchObject({
    ok: false,
    code: "service_restarting",
    reason: "placement_sealed",
  });
  expect(await start(d, "p", id)).toEqual({ ok: true });
  expect(await start(d, "p", "unused", id)).toEqual({ ok: true, code: "already_handled" });
  expect(await stop(d, "p", "unused")).toEqual(work("p", "unused"));
  expect(
    d.events.bodies.flatMap((b) => b.events ?? []).filter((e) => e.type === "tree_ended"),
  ).toHaveLength(0);
  expect(await stop(d, "p", id)).toEqual(work("p", id));
  expect(await stop(d, "p", "unknown")).toEqual(work("p", "unknown"));
  expectReceipt("p", "unknown");
  d = await boot("p");
  expect(await stop(d, "p", id)).toEqual(work("p", id));
  expect(await stop(d, "p", "unknown")).toEqual(work("p", "unknown"));
  expectReceipt("p", "unknown");
  expect(await start(d, "p", "unknown")).toMatchObject({
    ok: false,
    code: "service_restarting",
    reason: "placement_sealed",
  });
  expect(await start(d, "p", "unused", id)).toEqual({ ok: true, code: "already_handled" });
  expect(await start(d, "p", id)).toEqual({ ok: true });
  expect(files()).toHaveLength(limit);
  expect(registry.drivers).toHaveLength(1);
  d = await boot("replacement");
  expect(await start(d, "replacement", "unknown")).toEqual({ ok: true });
  expect(files()).toHaveLength(1);
});
it("keeps the tree fenced across delete, restart and a lost acknowledgement", async () => {
  let d = await boot("p");
  expect(await start(d, "p", "t")).toEqual({ ok: true });
  expect(await rawRequest(d.socketPath, { op: "delete", conversationId: "t" })).toEqual({
    ok: true,
  });
  d = await boot("p");
  expect(await stop(d, "p", "t")).toEqual(work("p", "t"));
  expect(await start(d, "p", "t")).toMatchObject({ ok: false });
  expect(registry.drivers).toHaveLength(1);
});
it("allows stop reconciliation while unidentified records block all launches", async () => {
  const trees = new TreeStore(stateDir, "p");
  trees.claim(admission("p", "bad"));
  writeFileSync(join(stateDir, "trees", files()[0] as string), "{");
  trees.claim(admission("p", "uncertain"));
  const confirm = vi.spyOn(TreeStore.prototype, "confirm");
  confirm.mockRejectedValueOnce(Object.assign(Error("not confirmed"), { code: "EPERM" }));
  try {
    const d = await boot("p");
    expect(await start(d, "p", "bad")).toMatchObject({ ok: false });
    expect(await start(d, "p", "uncertain")).toMatchObject({ ok: false });
    expect(await start(d, "p", "fine")).toMatchObject(reconciling);
    expect(await stop(d, "p", "uncertain")).toEqual(work("p", "uncertain"));
  } finally {
    confirm.mockRestore();
  }
});

it("reconciles an outbox append that committed just before a terminal journal update was lost", async () => {
  const a = admission("p", "crashed");
  const trees = new TreeStore(stateDir, "p");
  trees.claim(a);
  trees.fence(a, "failed");
  const event = { type: "tree_ended", payload: { ...work("p", "crashed"), reason: "failed" } };
  const body = { conversationId: a.conversationId, epoch: "oldEpoch", id: 41, events: [event] };
  writeFileSync(join(stateDir, "outbox.jsonl.epoch"), "oldEpoch");
  writeFileSync(join(stateDir, "outbox.jsonl"), `${JSON.stringify({ n: 41, body })}\n`);
  const d = await boot("p");
  expect(await stop(d, "p", "crashed")).toEqual(work("p", "crashed"));
  expect(await start(d, "p", "next")).toEqual({ ok: true });
  await d.events.next((b) => b.conversationId === "next" && b.state === "idle");
  expect(d.events.bodies.filter((b) => b.events?.some((e) => e.type === "tree_ended"))).toEqual([
    body,
  ]);
});

it("acknowledges an unused tree only once without retiring the original live binding", async () => {
  const d = await boot("p");
  expect(await start(d, "p", "first")).toEqual({ ok: true });
  for (let i = 0; i < 2; i++) {
    expect(await start(d, "p", "second", "first")).toEqual({ ok: true, code: "already_handled" });
    expect(await start(d, "p", "first")).toEqual({ ok: true });
  }
  await d.events.next((b) => !!b.events?.some((e) => e.type === "tree_ended"));
  expect(await stop(d, "p", "second")).toEqual(work("p", "second"));
  const a = admission("p", "first");
  expect(
    await rawRequest(
      d.socketPath,
      {
        op: "send",
        conversationId: "first",
        messageId: "next",
        interrupt: false,
        text: "second turn",
      },
      { ...a, action: { kind: "turn", messageId: "next" } },
    ),
  ).toEqual({ ok: true });
  expect(registry.drivers[0]?.sent).toEqual(["hi", "second turn"]);
  expect(
    d.events.bodies.flatMap((b) => b.events ?? []).filter((e) => e.type === "tree_ended"),
  ).toEqual([{ type: "tree_ended", payload: { ...work("p", "second"), reason: "interrupted" } }]);
});

it("seals a corrupt placement until replacement", async () => {
  const trees = new TreeStore(stateDir, "p");
  trees.claim(admission("p", "t"));
  writeFileSync(join(stateDir, "placement.json"), "{");
  let d = await boot("p");
  expect(JSON.parse(readFileSync(join(stateDir, "placement.json"), "utf8")).sealed).toBe(true);
  expect(await start(d, "p", "other")).toMatchObject({
    ok: false,
    code: "service_restarting",
    reason: "placement_sealed",
  });
  expect(await stop(d, "p", "t")).toEqual(work("p", "t"));
  d = await boot("q");
  expect(await start(d, "q", "new")).toEqual({ ok: true });
  expect(await start(d, "p", "t")).toMatchObject({ ok: false });
});

it("preserves fenced cleanup debt across rotation and restart and blocks only its conversation", async () => {
  const trees = new TreeStore(stateDir, "p");
  trees.claim(admission("p", "stuck"));
  const original = TreeStore.prototype.confirm;
  const spy = vi.spyOn(TreeStore.prototype, "confirm").mockImplementation(async function (
    this: TreeStore,
    w,
    dir,
  ) {
    if (w.treeId === "stuck") throw Error("unconfirmed");
    return original.call(this, w, dir);
  });
  try {
    for (const p of ["p", "q", "q", "r"]) {
      const d = await boot(p);
      expect(await start(d, p, "recover", "stuck", "next")).toMatchObject({
        ok: false,
        code: "service_restarting",
        reason: "reconciliation_pending",
      });
      expect(await start(d, p, `other-${p}`)).toEqual({ ok: true });
      if (p !== "p") {
        const dir = join(stateDir, "cleanup");
        expect(readdirSync(dir)).toHaveLength(1);
        expect(
          JSON.parse(readFileSync(join(dir, readdirSync(dir)[0] as string), "utf8")),
        ).toMatchObject({ work: work("p", "stuck"), stopped: true, conversationId: "stuck" });
      }
    }
  } finally {
    spy.mockRestore();
  }
  const d = await boot("r");
  expect(await start(d, "r", "recover", "stuck", "next")).toEqual({ ok: true });
  expect(readdirSync(join(stateDir, "cleanup"))).toHaveLength(0);
});

it("retains the previous bucket when all cleanup slots are occupied", async ({
  onTestFinished,
}) => {
  const limit = 8;
  const capacity = vi.spyOn(TreeStore.prototype, "cleanupLimit", "get").mockReturnValue(limit);
  onTestFinished(() => {
    capacity.mockRestore();
  });
  const trees = new TreeStore(stateDir, "p");
  trees.claim(admission("p", "waiting"));
  const dir = join(stateDir, "cleanup");
  for (let i = 0; i < limit; i++) {
    const w = work("old", `unresolved-${i}`);
    const hash = createHash("sha256").update(JSON.stringify(w)).digest("hex");
    writeFileSync(
      join(dir, `${hash}.json`),
      JSON.stringify({
        work: w,
        conversationId: "other",
        stopped: true,
        reason: "interrupted",
        processes: [],
      }),
    );
  }
  const originalDebts = readdirSync(dir).sort();
  const spy = vi.spyOn(TreeStore.prototype, "confirm").mockRejectedValue(Error("unconfirmed"));
  const logs: string[] = [];
  try {
    daemon = await startTestDaemon({
      stateDir,
      registry,
      placementId: "q",
      log: (m) => logs.push(m),
    });
    expect(await start(daemon, "q", "blocked")).toMatchObject({
      ok: false,
      code: "service_restarting",
      reason: "reconciliation_pending",
    });
    expect(logs.some((m) => m.includes(`${limit} cleanup slots`))).toBe(true);
    for (let i = 0; i < 2; i++)
      expect(await stop(daemon, "q", "unseen")).toEqual(work("q", "unseen"));
    expect(await stop(daemon, "p", "unseen")).toMatchObject({ ok: false });
    expect(files()).toHaveLength(1);
    expect(readdirSync(dir).sort()).toEqual(originalDebts);
    expect(JSON.parse(readFileSync(join(stateDir, "placement.json"), "utf8")).id).toBe("p");
    expect(registry.drivers).toHaveLength(0);
    await daemon.stop();
    daemon = undefined;
    // One confirmed exit frees a slot for the fenced tree in the old bucket.
    const retry = new TreeStore(stateDir, "q");
    vi.useFakeTimers();
    try {
      await retry.recover();
      expect(() => retry.claim(admission("q", "blocked"))).toThrow(/Restarting/);
      spy.mockResolvedValueOnce(undefined);
      await vi.advanceTimersByTimeAsync(5000);
      expect(() => retry.claim(admission("q", "blocked"))).not.toThrow();
      expect(readdirSync(dir)).toHaveLength(limit);
      expect(JSON.parse(readFileSync(join(stateDir, "placement.json"), "utf8")).id).toBe("q");
    } finally {
      retry.close();
      vi.useRealTimers();
    }
  } finally {
    spy.mockRestore();
  }
});

it("quarantines legacy keys without acknowledging their stops or blocking replacement", async () => {
  new TreeStore(stateDir, "p");
  const w = work("p", "legacy");
  const key = createHash("sha256").update(w.treeId).digest("hex");
  writeFileSync(
    join(stateDir, "trees", `${key}.json`),
    JSON.stringify({ work: w, stopped: false, processes: [] }),
  );
  const d = await boot("p");
  expect(await start(d, "p", "legacy")).toMatchObject({ ok: false });
  expect(await stop(d, "p", "legacy")).toMatchObject({ ok: false });
  expect(await start(d, "p", "other")).toMatchObject(reconciling);
  const next = await boot("q");
  expect(JSON.parse(readFileSync(join(stateDir, "placement.json"), "utf8")).id).toBe("q");
  expect(await start(next, "q", "legacy")).toMatchObject(reconciling);
});

it("automatically unblocks a conversation after a successful reconciliation retry", async () => {
  new TreeStore(stateDir, "p").claim(admission("p", "pending"));
  const next = new TreeStore(stateDir, "q");
  const retry = { ...admission("q", "new"), conversationId: "pending" };
  vi.useFakeTimers();
  try {
    vi.spyOn(next, "confirm").mockRejectedValueOnce(Error("still alive"));
    await next.recover();
    expect(() => next.claim(retry)).toThrow(/Restarting/);
    await vi.advanceTimersByTimeAsync(5000);
    expect(() => next.claim(retry)).not.toThrow();
    expect(readdirSync(join(stateDir, "cleanup"))).toHaveLength(0);
  } finally {
    next.close();
    vi.useRealTimers();
  }
});

it("echoes only the incoming placement's stops during a failed rotation and retries installation", async () => {
  new TreeStore(stateDir, "p");
  const obstruction = join(stateDir, "placement.json.tmp");
  mkdirSync(obstruction);
  const logs: string[] = [];
  daemon = await startTestDaemon({
    stateDir,
    registry,
    placementId: "q",
    log: (m) => logs.push(m),
  });
  expect(logs.some((m) => m.includes("recovery paused"))).toBe(true);
  expect(await start(daemon, "q", "waiting")).toMatchObject(reconciling);
  expect(await stop(daemon, "q", "unknown")).toEqual(work("q", "unknown"));
  expectReceipt("q", "unknown");
  expect(await stop(daemon, "p", "unknown")).toMatchObject({ ok: false });
  expect(files()).toEqual([]);
  rmSync(obstruction, { recursive: true });
  await vi.waitFor(
    () => expect(JSON.parse(readFileSync(join(stateDir, "placement.json"), "utf8")).id).toBe("q"),
    { timeout: 10000 },
  );
  expect(await start(daemon, "q", "fresh")).toEqual({ ok: true });
});

it("keeps the daemon available on quarantine I/O errors and preserves unidentified evidence across restarts", async () => {
  const trees = new TreeStore(stateDir, "p");
  trees.claim(admission("p", "bad"));
  const path = join(stateDir, "trees", files()[0] as string);
  writeFileSync(path, "{");
  mkdirSync(`${path}.bad`);
  let d = await boot("p");
  expect(await start(d, "p", "other")).toMatchObject(reconciling);
  expect(readFileSync(path, "utf8")).toBe("{");
  rmSync(`${path}.bad`, { recursive: true });
  for (const p of ["p", "p", "q", "q"]) {
    d = await boot(p);
    expect(await start(d, p, "other")).toMatchObject(reconciling);
    expect(await stop(d, p, "unknown")).toEqual(work(p, "unknown"));
  }
  expect(readdirSync(join(stateDir, "cleanup")).filter((n) => n.endsWith(".bad"))).toHaveLength(1);
  expect(registry.drivers).toHaveLength(0);
});

it("does not infer an empty incoming placement when marker quarantine fails", async () => {
  writeFileSync(join(stateDir, "placement.json"), "{");
  mkdirSync(join(stateDir, "placement.json.bad.tmp"));
  const d = await boot("p");
  expect(await start(d, "p", "new")).toMatchObject(reconciling);
  expect(await stop(d, "p", "unknown")).toMatchObject({ ok: false });
  expect(files()).toEqual([]);
  expect(registry.drivers).toHaveLength(0);
});

it("persists exact pre-launch stop receipts before echo and leaves them to the device across replacement", async () => {
  let d = await boot("old-id");
  for (let i = 0; i < 2; i++) {
    expect(await stop(d, "old-id", "not_seen")).toEqual(work("old-id", "not_seen"));
    expectReceipt("old-id", "not_seen");
    expect(readdirSync(receiptDir("old-id"))).toEqual([digest("not_seen")]);
  }
  expect(await start(d, "old-id", "not_seen")).toMatchObject({ ok: false });
  for (const p of ["old-id", "new-id"]) {
    d = await boot(p);
    expectReceipt("old-id", "not_seen");
  }
  expect(await stop(d, "new-id", "not_seen")).toEqual(work("new-id", "not_seen"));
  expectReceipt("new-id", "not_seen");
  expectReceipt("old-id", "not_seen");
});

it("never publishes a receipt for an unconfirmed exit or a foreign placement", async () => {
  const d = await boot("p");
  expect(await start(d, "p", "live")).toEqual({ ok: true });
  expect(await stop(d, "other", "live")).toMatchObject({ ok: false });
  expect(existsSync(receiptPath("other", "live"))).toBe(false);
  const confirm = vi
    .spyOn(TreeStore.prototype, "confirm")
    .mockRejectedValue(Error("exit uncertain"));
  try {
    expect(await stop(d, "p", "live")).toMatchObject({ ok: false });
    expect(existsSync(receiptPath("p", "live"))).toBe(false);
  } finally {
    confirm.mockRestore();
  }
  expect(await stop(d, "p", "live")).toEqual(work("p", "live"));
  expectReceipt("p", "live");
});

it("withholds the echo when publication fails and retries a dead tree without relaunching", async () => {
  const d = await boot("p");
  expect(await start(d, "p", "live")).toEqual({ ok: true });
  mkdirSync(receiptPath("p", "live"), { recursive: true, mode: 0o700 });
  expect(await stop(d, "p", "live")).toMatchObject({ ok: false });
  expect(await start(d, "p", "live", "live", "another")).toMatchObject({ ok: false });
  rmSync(receiptPath("p", "live"), { recursive: true });
  expect(await stop(d, "p", "live")).toEqual(work("p", "live"));
  expectReceipt("p", "live");
  expect(readdirSync(receiptDir("p"))).toEqual([digest("live")]);
  expect(registry.drivers).toHaveLength(1);
});

it("does not follow a linked staging file or treat receipt contents as a tree journal", async () => {
  mkdirSync(receiptDir("p"), { recursive: true, mode: 0o700 });
  const file = receiptPath("p", "absent");
  writeFileSync(file, "untrusted", { mode: 0o600 });
  symlinkSync(file, `${file}.tmp`);
  const d = await boot("p");
  expect(files()).toEqual([]);
  expect(await stop(d, "p", "absent")).toMatchObject({ ok: false });
  expect(readFileSync(file, "utf8")).toBe("untrusted");
  expect(files()).toHaveLength(1);
});
