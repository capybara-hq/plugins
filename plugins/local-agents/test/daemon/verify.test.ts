import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type JsonValue,
  type ServiceVerifyResult,
  type SignedApproval,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import { type FakeHostVerifySocket, fakeHostVerifySocket } from "@capybara-hq/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RealRegistry } from "../../daemon/drivers/registry.js";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import { SessionStore } from "../../daemon/sessions.js";
import { alive, fakeMachine } from "./drivers/helpers.js";
import { rawRequest, removeDir, startTestDaemon, type TestDaemon } from "./helpers.js";

const service = "local-agents.agents";
const approval: SignedApproval = {
  statement: {
    v: 1,
    orgId: "org",
    deviceId: "dev",
    keysEpoch: "epoch",
    origin: "https://example.com",
    kind: "host-call",
    service,
    scope: {},
    subject: "test",
    lifetime: "call",
    nonce: "AAAAAAAAAAAAAAAAAAAAAA",
    issuedAt: 1,
    expiresAt: 2,
  },
  keyId: "test-key",
  signature: { type: "app", signature: "AQID" },
};
let machine: FakeHostVerifySocket;
let daemon: TestDaemon;
let registry: FakeRegistry;
let verdict: ServiceVerifyResult | Promise<ServiceVerifyResult>;
let root: string;
const start = (extra = {}, approvals: SignedApproval[] = [approval]) =>
  rawRequest(
    daemon.socketPath,
    {
      op: "start",
      conversationId: "conv",
      kind: "agy",
      cwd: root,
      mode: "yolo",
      messageId: "m",
      text: "hello",
      ...extra,
    },
    approvals,
  );
const claims = async (scope: JsonValue, delegation = false): Promise<ServiceVerifyResult> => ({
  valid: true,
  service,
  digest: await statementDigestId(approval.statement),
  issuedAt: 1,
  expiresAt: Date.now() + 60000,
  conversationId: "conv",
  keyId: "test-key",
  clientName: "test",
  scope,
  ...(delegation
    ? ({ kind: "delegation", lifetime: "conversation" } as const)
    : ({ kind: "host-call", lifetime: "call" } as const)),
});
beforeEach(async () => {
  registry = new FakeRegistry();
  machine = await fakeHostVerifySocket({ service, answer: () => verdict });
  root = realpathSync(mkdtempSync(join(tmpdir(), "cap-verify-")));
  daemon = await startTestDaemon({
    stateDir: root,
    home: root,
    eventSocketPath: machine.path,
    registry,
  });
  verdict = await claims({ modes: ["yolo"], roots: [root], initiators: ["person"] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await daemon.stop();
  removeDir(daemon.stateDir);
  await machine.close();
});
it.each([
  ["claude", "bypassPermissions"],
  ["codex", "full-access"],
  ["agy", "yolo"],
])("refuses unsigned %s starts even with body approvals", async (kind, mode) => {
  expect(await start({ kind, mode, approvals: [approval] }, [])).toMatchObject({
    ok: false,
    error: "This mode needs your signature",
  });
  expect(registry.drivers).toHaveLength(0);
});
it("never uses a bundled remember-only record as start authority", async () => {
  expect(await start({}, [{ ...approval, rememberOnly: true }])).toMatchObject({
    ok: false,
    code: "start_signature_required",
  });
  expect(machine.verifies).toHaveLength(0);
  expect(registry.drivers).toHaveLength(0);
});
it("uses only verified claims and checkpoints a successful start before re-entry", async () => {
  expect(await start()).toEqual({ ok: true });
  expect(await start()).toEqual({ ok: true });
  expect(machine.verifies).toHaveLength(1);
  expect(registry.drivers).toHaveLength(1);
});
it("defaults agent starts to yolo and requires a matching live delegation", async () => {
  const agent = { initiator: "agent", mode: undefined };
  const scope = { modes: ["yolo"], roots: [root], initiators: ["agent"] };
  verdict = await claims(scope);
  expect((await start(agent)).ok).toBe(false);
  verdict = await claims(scope, true);
  expect((await start({ ...agent, cwd: `${root}-other` })).ok).toBe(false);
  symlinkSync(join(root, ".."), join(root, "link"));
  expect((await start({ ...agent, cwd: join(root, "link") })).ok).toBe(false);
  expect((await start({})).ok).toBe(false);
  expect((await start({ ...agent, mode: "other" })).ok).toBe(false);
  const valid = await verdict;
  verdict = { ...valid, issuedAt: 1, expiresAt: 2 } as ServiceVerifyResult;
  expect((await start(agent)).ok).toBe(false);
  verdict = valid;
  mkdirSync(join(root, "sub"));
  expect(await start({ ...agent, cwd: join(root, "sub") })).toEqual({ ok: true });
  expect(registry.drivers).toHaveLength(1);
});
it("fails closed on machine refusal, wrong digest, conversation or unavailable socket", async () => {
  const valid = await verdict;
  if (!valid.valid) throw Error();
  for (const result of [
    { ...valid, digest: "B".repeat(43) },
    { ...valid, conversationId: "other" },
    { valid: false, reason: "revoked" } as const,
  ]) {
    verdict = result;
    expect((await start()).ok).toBe(false);
  }
  await machine.close();
  expect((await start()).ok).toBe(false);
  expect(registry.drivers).toHaveLength(0);
});
it("binds an allow to the open request, option and conversation", async () => {
  expect(await start({ mode: "default", text: "ask me" }, [])).toEqual({ ok: true });
  const req = {
    op: "answer",
    conversationId: "conv",
    requestId: "fake-conv-t1-r",
    optionId: "allow",
  };
  const answer = (approvals: SignedApproval[]) => rawRequest(daemon.socketPath, req, approvals);
  const latest = () =>
    machine.events
      .flatMap((event) => JSON.parse(new TextDecoder().decode(event.body)).events ?? [])
      .filter((e) => e.type === "external_request")
      .at(-1)?.payload.requestId;
  const refresh = async () => {
    const old = req.requestId;
    await expect.poll(latest).not.toBe(old);
    req.requestId = latest();
    expect(req.requestId).toBeTruthy();
  };
  await expect.poll(latest).toBe(req.requestId);
  expect((await answer([])).ok).toBe(false);
  await refresh();
  for (const change of [
    { requestId: "other" },
    { optionId: "other" },
    { conversationId: "other" },
  ]) {
    verdict = await claims({ ...req, ...change });
    expect((await answer([approval])).ok).toBe(false);
    await refresh();
  }
  verdict = { valid: false, reason: "expired" };
  expect(await answer([approval])).toMatchObject({
    ok: false,
    error: "This answer needs your signature",
  });
  await refresh();
  verdict = await claims(req);
  expect(await answer([approval])).toEqual({ ok: true });
  const count = machine.verifies.length;
  expect(await answer([approval])).toMatchObject({ ok: false, code: "request_closed" });
  expect(machine.verifies).toHaveLength(count);
});

it("runs a free-mode signed start only inside its verified workspace", async () => {
  expect((await start({ cwd: null })).ok).toBe(false);
  const workspace = join(root, ".capybara/workspace/dev");
  mkdirSync(workspace, { recursive: true });
  verdict = await claims({
    modes: ["yolo"],
    roots: ["~/.capybara/workspace/dev"],
    initiators: ["person"],
  });
  expect(await start({ cwd: null })).toEqual({ ok: true });
  expect(registry.drivers[0]?.cwd).toBe(workspace);
});

it.each([
  ["codex", "read-only"],
  ["claude", "manual"],
  ["agy", "default"],
])("persists the safe default for %s", async (kind, mode) => {
  for (const bad of ["toString", "__proto__", "unknown", "", false]) {
    expect((await start({ kind, mode: bad }, [])).ok).toBe(false);
  }
  expect((await start({ kind, mode: undefined }, [])).ok).toBe(true);
  expect((await new SessionStore(root).read("conv"))?.mode).toBe(mode);
});
it("refuses parent paths and symlinks even without a signature", async () => {
  symlinkSync(root, join(root, "link"));
  for (const cwd of [`${root}/link`, `${root}/link/..`]) {
    expect((await start({ cwd, mode: "default" }, [])).ok).toBe(false);
  }
  expect(registry.drivers).toHaveLength(0);
});

const restart = async () => {
  await daemon.stop();
  daemon = await startTestDaemon({
    stateDir: root,
    home: root,
    eventSocketPath: machine.path,
    registry,
  });
};
it.each(["replayed", "revoked"] as const)(
  "requires a fresh signature after a crash and a %s verdict",
  async (reason) => {
    const scope = { modes: ["yolo"], roots: [root], initiators: ["person"] };
    const signed = {
      ...approval,
      statement: {
        ...approval.statement,
        scope,
        conversationId: "conv",
        expiresAt: Date.now() + 60000,
      },
    };
    const digest = await statementDigestId(signed.statement);
    const accepted = await claims(scope);
    verdict = { ...accepted, digest };
    vi.spyOn(SessionStore.prototype, "write").mockRejectedValueOnce(Error("crash after spending"));
    expect(await start({}, [signed])).toMatchObject({ ok: false, error: "crash after spending" });
    expect(machine.verifies).toHaveLength(1);
    expect(registry.drivers).toHaveLength(0);
    await restart();
    verdict = { valid: false, reason, digest };
    expect((await start({ text: "changed" }, [signed])).ok).toBe(false);
    expect((await start({}, [approval])).ok).toBe(false);
    expect(await start({}, [signed])).toMatchObject({
      ok: false,
      code: "start_signature_required",
    });
    expect(registry.drivers).toHaveLength(0);
    expect(machine.verifies).toHaveLength(2);
  },
);
const send = () =>
  rawRequest(daemon.socketPath, {
    op: "send",
    conversationId: "conv",
    messageId: "m2",
    text: "queued",
  });
const delegate = async (mode = "yolo") =>
  claims({ modes: [mode], roots: [root], initiators: ["agent"] }, true);
it("revocation stops the active driver before another message", async () => {
  verdict = await delegate();
  expect(await start({ initiator: "agent", text: "hold" })).toEqual({ ok: true });
  const driver = registry.drivers[0];
  if (!driver) throw Error();
  const stop = vi.spyOn(driver, "stop");
  verdict = { valid: false, reason: "revoked" };
  expect((await send()).ok).toBe(false);
  expect(stop).toHaveBeenCalledOnce();
  expect(driver.sent).toEqual(["hold"]);
});
it("rechecks a saved delegation before resume", async () => {
  verdict = await delegate();
  expect(await start({ initiator: "agent" })).toEqual({ ok: true });
  await expect.poll(() => daemon.daemon.sessions.busyReason()).toBeUndefined();
  await restart();
  verdict = { valid: false, reason: "revoked" };
  expect((await send()).ok).toBe(false);
  expect(machine.verifies).toHaveLength(2);
  expect(registry.drivers[1]?.sessionId).toBeUndefined();
});
it.each(["expiry", "revocation"])(
  "stops a running turn on %s without waiting for another message",
  async (reason) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    verdict = await delegate();
    expect(await start({ initiator: "agent", text: "hold" })).toEqual({ ok: true });
    const driver = registry.drivers[0];
    if (!driver) throw Error();
    const stop = vi.spyOn(driver, "stop");
    if (reason === "revocation") verdict = { valid: false, reason: "revoked" };
    await vi.advanceTimersByTimeAsync(reason === "expiry" ? 60000 : 5000);
    vi.useRealTimers();
    await expect.poll(() => stop.mock.calls.length).toBe(1);
    await expect.poll(() => daemon.daemon.sessions.busyReason()).toBeUndefined();
  },
);
it.each(["expiry", "stalled verifier"])(
  "%s kills the running process tree and discards queued work",
  async (reason) => {
    const m = fakeMachine(["codex"]);
    try {
      await daemon.stop();
      const pidFile = join(m.dir, "child.pid");
      m.env.FAKE_CHILD_PID_FILE = pidFile;
      daemon = await startTestDaemon({
        stateDir: root,
        home: root,
        eventSocketPath: machine.path,
        registry: new RealRegistry({ env: m.env, home: m.dir }),
      });
      verdict = {
        ...(await delegate("full-access")),
        expiresAt: Date.now() + (reason === "expiry" ? 3000 : 60000),
      } as ServiceVerifyResult;
      expect(
        await start({ kind: "codex", mode: "full-access", initiator: "agent", text: "hold" }),
      ).toEqual({ ok: true });
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(alive(pid)).toBe(true);
      expect(await send()).toEqual({ ok: true });
      if (reason === "stalled verifier") {
        verdict = new Promise(() => {});
        expect(
          await rawRequest(daemon.socketPath, {
            op: "send",
            conversationId: "conv",
            messageId: "m3",
            text: "also queued",
          }),
        ).toMatchObject({ ok: false });
      }
      await expect.poll(() => alive(pid), { timeout: 10000 }).toBe(false);
      await expect.poll(() => daemon.daemon.sessions.busyReason()).toBeUndefined();
      expect(m.starts()).toHaveLength(1);
      expect(
        machine.events.some((e) => new TextDecoder().decode(e.body).includes("echo: queued")),
      ).toBe(false);
    } finally {
      m.remove();
    }
  },
);
