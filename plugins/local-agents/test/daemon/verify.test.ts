import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type JsonValue,
  type ServiceVerifyResult,
  type SignedApproval,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import { type FakeHostVerifySocket, fakeHostVerifySocket } from "@capybara-hq/testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FakeRegistry } from "../../daemon/fake-driver.js";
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
let verdict: ServiceVerifyResult;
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
  const valid = verdict;
  verdict = { ...valid, issuedAt: 1, expiresAt: 2 } as ServiceVerifyResult;
  expect((await start(agent)).ok).toBe(false);
  verdict = valid;
  mkdirSync(join(root, "sub"));
  expect(await start({ ...agent, cwd: join(root, "sub") })).toEqual({ ok: true });
  expect(registry.drivers).toHaveLength(1);
});
it("fails closed on machine refusal, wrong digest, conversation or unavailable socket", async () => {
  const valid = verdict;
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
  await expect.poll(() => machine.events.length).toBeGreaterThanOrEqual(3);
  expect((await answer([])).ok).toBe(false);
  for (const change of [
    { requestId: "other" },
    { optionId: "other" },
    { conversationId: "other" },
  ]) {
    verdict = await claims({ ...req, ...change });
    expect((await answer([approval])).ok).toBe(false);
  }
  verdict = await claims(req);
  expect(await answer([approval])).toEqual({ ok: true });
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
