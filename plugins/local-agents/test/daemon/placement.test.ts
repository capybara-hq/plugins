import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_AGENT_PLACEMENT_TREE_LIMIT, type ServiceAdmission } from "@capybara-hq/plugin-sdk";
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
  action: { kind: "launch", messageId: "m" },
});
const start = (d: TestDaemon, p: string, t: string) =>
  rawRequest(
    d.socketPath,
    { op: "start", conversationId: t, messageId: "m", kind: "claude", cwd: stateDir, text: "hi" },
    admission(p, t),
  );
const stop = (d: TestDaemon, p: string, t: string) =>
  rawRequest(d.socketPath, undefined, { kind: "stopTree", ...work(p, t) });
const boot = async (placementId?: string) => {
  await daemon?.stop();
  daemon = await startTestDaemon({ stateDir, registry, placementId });
  return daemon;
};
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
it("reserves the last slot once, seals durably and still acknowledges cleanup", async () => {
  new TreeStore(stateDir, "p");
  // Seed the same terminal files without thousands of fsync calls.
  for (let n = 1; n < LOCAL_AGENT_PLACEMENT_TREE_LIMIT; n++) {
    const w = work("p", `reserved-${n}`);
    const hash = createHash("sha256").update(JSON.stringify(w)).digest("hex");
    writeFileSync(
      join(stateDir, "trees", `${hash}.json`),
      JSON.stringify({ work: w, stopped: true, processes: [] }),
    );
  }
  let d = await boot("p");
  const results = await Promise.all([start(d, "p", "lastA"), start(d, "p", "lastB")]);
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  const id = results[0]?.ok ? "lastA" : "lastB";
  expect(registry.drivers).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(stateDir, "placement.json"), "utf8")).sealed).toBe(true);
  expect(await start(d, "p", "overflow")).toMatchObject({ ok: false });
  expect(await stop(d, "p", id)).toEqual(work("p", id));
  expect(await stop(d, "p", "unknown")).toEqual(work("p", "unknown"));
  d = await boot("p");
  expect(await stop(d, "p", id)).toEqual(work("p", id));
  expect(await stop(d, "p", "unknown")).toEqual(work("p", "unknown"));
  expect(await start(d, "p", "unknown")).toMatchObject({ ok: false });
  expect(files()).toHaveLength(LOCAL_AGENT_PLACEMENT_TREE_LIMIT);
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
it("does not let a damaged record or unconfirmed exit block unrelated work", async () => {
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
    expect(await start(d, "p", "fine")).toEqual({ ok: true });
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
