import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseExternalEvents } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { FakeRegistry } from "../../daemon/fake-driver.js";
import { RESTART_INTERRUPTED_MESSAGE } from "../../daemon/sessions.js";
import {
  admittedRequest,
  rawRequest,
  removeDir,
  startTestDaemon,
  type TestDaemon,
} from "./helpers.js";

let root: string;
let daemon: TestDaemon | undefined;
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  removeDir(root);
});

// rc.8 stores the host PID in the device connection, outside CAPYBARA_SERVICE_STATE.
// An interrupted protected start has an intent but has not written session metadata yet.
function legacyState() {
  root = mkdtempSync(join(tmpdir(), "rc8-"));
  cpSync(new URL("../fixtures/rc8/", import.meta.url), root, { recursive: true });
  const stateDir = join(root, "svc-host", "local-agents.agents");
  return {
    stateDir,
    outbox: join(stateDir, "outbox.jsonl"),
    pid: join(root, "host-services-run", "local-agents.agents.json"),
  };
}

it("retires a protocol 8 turn once without reopening its signed session or pending intent", async () => {
  const { stateDir, outbox, pid } = legacyState();
  const registry = new FakeRegistry();
  const detect = vi.spyOn(registry, "detect");
  const usage = vi.spyOn(registry, "usage");
  const before = readFileSync(pid);
  const boot = async () => {
    daemon = await startTestDaemon({ stateDir, registry, placementId: "fresh-v9" });
    return daemon;
  };
  let d = await boot();
  await d.events.next((b) => b.conversationId === "legacy" && b.state === "idle");
  const send = {
    op: "send",
    conversationId: "legacy",
    messageId: "queued",
    text: "not for replay",
    interrupt: false,
  };
  expect(await rawRequest(d.socketPath, send)).toMatchObject({ ok: false });
  expect(
    await rawRequest(d.socketPath, {
      op: "start",
      kind: "claude",
      conversationId: "interrupted",
      messageId: "pending-start",
      cwd: "/tmp",
      mode: "yolo",
      text: "never replay this input",
    }),
  ).toMatchObject({ ok: false });
  expect(await admittedRequest(d.socketPath, { ...send, messageId: "fresh" })).toMatchObject({
    ok: false,
  });
  await d.stop();
  daemon = undefined;
  const bodies = d.events.bodies;
  expect(bodies.flatMap((b) => b.events ?? [])).toEqual([
    {
      type: "external_message",
      payload: { messageId: "result", role: "assistant", text: "Completed output" },
    },
    ...["delivered", "pending"].map((requestId) => ({
      type: "external_request_closed",
      payload: { requestId, reason: "restarted" },
    })),
    { type: "external_turn", payload: { state: "failed", error: RESTART_INTERRUPTED_MESSAGE } },
  ]);
  for (const body of bodies)
    if (body.events) expect(parseExternalEvents(body.events)).toEqual(body.events);
  expect(bodies.find((b) => b.events?.[0]?.type === "external_message")).toMatchObject({
    id: 4,
    epoch: "rc8Epoch0001",
  });
  expect(bodies.at(-1)).toMatchObject({ state: "idle", epoch: "rc8Epoch0001", id: 7 });
  expect(readFileSync(`${outbox}.cursor`, "utf8")).toBe("7");
  expect(readFileSync(pid)).toEqual(before);
  expect(registry.drivers).toHaveLength(0);
  d = await boot();
  await d.stop();
  daemon = undefined;
  expect(d.events.bodies).toEqual([]);
  expect(registry.drivers).toHaveLength(0);
  expect(detect).not.toHaveBeenCalled();
  expect(usage).not.toHaveBeenCalled();
});

it("advances past a trailing unbound request even without surviving session metadata", async () => {
  const { stateDir, outbox, pid } = legacyState();
  removeDir(join(stateDir, "sessions"));
  writeFileSync(pid, "unreadable legacy process identity");
  writeFileSync(outbox, `${readFileSync(outbox, "utf8").split("\n").slice(0, 2).join("\n")}\n`);
  const registry = new FakeRegistry();
  daemon = await startTestDaemon({ stateDir, registry, placementId: "fresh-v9" });
  const d = daemon;
  await d.stop();
  daemon = undefined;
  expect(d.events.bodies).toEqual([]);
  expect(readFileSync(`${outbox}.cursor`, "utf8")).toBe("2");
  expect(registry.drivers).toHaveLength(0);
});

it("keeps valid events and their original numbering beside an unbound request", async () => {
  const { stateDir, outbox } = legacyState();
  removeDir(join(stateDir, "sessions"));
  const lines = readFileSync(outbox, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const mixed = lines[1];
  const valid = {
    type: "external_request",
    payload: {
      treeId: "current",
      turnId: "turn",
      requestId: "v9",
      title: "Continue?",
      options: [{ id: "deny", label: { zh: "拒绝", en: "Deny" }, answer: { decision: "deny" } }],
    },
  };
  mixed.body.events.push(...lines[3].body.events, valid);
  writeFileSync(outbox, `${JSON.stringify(mixed)}\n`);
  const registry = new FakeRegistry();
  const d = await startTestDaemon({ stateDir, registry, placementId: "fresh-v9" });
  daemon = d;
  await d.events.next((b) => b.conversationId === "legacy");
  expect(d.events.bodies[0]).toEqual({
    conversationId: "legacy",
    id: 2,
    epoch: "rc8Epoch0001",
    events: parseExternalEvents([...lines[3].body.events, valid]),
  });
  expect(registry.drivers).toHaveLength(0);
});
