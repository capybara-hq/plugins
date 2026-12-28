import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  localAgentModeDigest,
  localAgentModePolicy,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import { expect, it, onTestFinished } from "vitest";
import { CodexDriver } from "../../daemon/drivers/codex.js";
import type { DriverObservation } from "../../daemon/protocol.js";
import { fakeMachine } from "./drivers/helpers.js";
import { rawRequest, reconnect, removeDir, startTestDaemon, turnEnded } from "./helpers.js";
import {
  challenge,
  identity,
  observationWire,
  placementId,
  register,
  registration,
} from "./observation-wire.js";

const verified = new Set(["codex"] as const);
type State = DriverObservation | "withdrawn";

async function fixture(env: Record<string, string> = {}) {
  const machine = fakeMachine(["codex"], env);
  onTestFinished(() => machine.remove());
  let child!: ChildProcessWithoutNullStreams;
  class RecordedCodex extends CodexDriver {
    protected override recordLaunch(proc: ChildProcessWithoutNullStreams) {
      super.recordLaunch(proc);
      child = proc;
    }
  }
  const d = await startTestDaemon({
    placementId,
    registry: {
      async detect() {
        throw Error("unexpected scan");
      },
      async usage() {
        throw Error("unexpected usage");
      },
      create(kind, sink) {
        expect(kind).toBe("codex");
        return new RecordedCodex({ env: machine.env }, sink);
      },
    },
  });
  onTestFinished(async () => {
    await d.stop();
    removeDir(d.stateDir);
  });
  const { sessions } = d.daemon;
  const treeId = randomUUID();
  const conversationId = "c";
  const cwd = machine.dir;
  const mode = localAgentModePolicy("codex", "person").mode;
  function call(body: object, action: ServiceAdmission["action"]) {
    return rawRequest(d.socketPath, { ...body, conversationId }, {
      service: "local-agents.agents",
      placementId,
      treeId,
      orgId: "org",
      accountId: "owner",
      deviceId: "device",
      conversationId,
      agent: "codex",
      initiator: "person",
      root: cwd,
      cwd,
      mode,
      modeDigest: localAgentModeDigest("codex", mode),
      action,
    } satisfies ServiceAdmission);
  }
  function start(text: string) {
    return call(
      { op: "start", messageId: "m", kind: "codex", cwd, mode, text },
      { kind: "launch", messageId: "m" },
    );
  }
  const { peer, pipe, next } = await observationWire((id, trees) =>
    sessions.observe(id, trees, verified),
  );
  sessions.watchObservations(placementId, pipe.changed, verified);
  peer.write(register());
  expect(await next()).toEqual(registration);
  let key = randomUUID();
  let seq = 0;
  function expected(state: State) {
    return { ...identity, type: "report", challenge: key, seq: seq + 1, rows: [{ treeId, state }] };
  }
  // A start and its first notification can share a read. Check each frame, allowing
  // the pipe to coalesce an intermediate state before it samples the selected tree.
  async function report(state: State, intermediate?: State) {
    let frame = await next();
    if (intermediate && frame?.type === "report" && frame.rows[0]?.state === intermediate) {
      expect(frame).toEqual(expected(intermediate));
      seq++;
      frame = await next();
    }
    expect(frame).toEqual(expected(state));
    seq++;
  }
  async function select(state: State) {
    key = randomUUID();
    seq = 0;
    peer.write(challenge([treeId], { challenge: key }));
    await report(state);
  }
  // If running was visible, waiting must withdraw it. Even if coalesced, a
  // fresh challenge during the approval must independently return withdrawn.
  async function waiting() {
    const fresh = randomUUID();
    peer.write(challenge([treeId], { challenge: fresh }));
    const frame = await next();
    if (frame?.type === "report" && frame.challenge === key) {
      expect(frame).toEqual(expected("running"));
      seq++;
      await report("withdrawn");
      key = fresh;
      seq = 0;
      await report("withdrawn");
    } else {
      key = fresh;
      seq = 0;
      expect(frame).toEqual(expected("withdrawn"));
      seq++;
    }
  }
  await select("withdrawn");
  return { d, start, call, report, select, waiting, child: () => child };
}

it("reports a held first turn, resamples it on reconnect and withdraws on abrupt exit", async () => {
  const { d, start, child, report, select } = await fixture();
  expect(await start("hold")).toEqual({ ok: true });
  await report("running");
  reconnect(d);
  await select("running");
  expect(child().kill("SIGKILL")).toBe(true);
  await report("withdrawn");
  await d.events.next(turnEnded("c"));
  await select("withdrawn");
});

it("withholds state during approval and reports idle only after completion", async () => {
  const { d, start, call, select, report, waiting } = await fixture();
  expect(await start("ask")).toEqual({ ok: true });
  await d.events.next((b) => b.state === "waiting");
  const requestId = d.events.bodies
    .flatMap((b) => b.events ?? [])
    .find((e) => e.type === "external_request")?.payload.requestId;
  if (typeof requestId !== "string") throw Error("missing approval");
  await waiting();
  const optionId = "decline";
  expect(
    await call(
      { op: "answer", requestId, optionId },
      { kind: "answer", requestId, optionId, decision: "deny", route: "web", turnId: "m" },
    ),
  ).toEqual({ ok: true });
  await d.events.next(turnEnded("c"));
  await report("idle", "running");
  reconnect(d);
  await select("idle");
});

it.each(["current", "legacy"])(
  "never restores idle from a replayed completion during a new turn (%s)",
  async (version) => {
    const { d, start, call, select, report } = await fixture({ FAKE_REPLAY_COMPLETION: version });
    expect(await start("hello")).toEqual({ ok: true });
    await d.events.next(turnEnded("c"));
    await report("idle", "running");
    expect(
      await call(
        { op: "send", text: "hold", interrupt: false, messageId: "m2" },
        { kind: "turn", messageId: "m2" },
      ),
    ).toEqual({ ok: true });
    // Only the current protocol confirms the successor is in progress.
    if (version === "current") await report("running", "withdrawn");
    else await report("withdrawn");
    await select(version === "current" ? "running" : "withdrawn");
  },
);

it("withdraws idle on input closure even before the child exits", async () => {
  const { d, start, child, select, report } = await fixture();
  expect(await start("hello")).toEqual({ ok: true });
  await d.events.next(turnEnded("c"));
  await report("idle", "running");
  const proc = child();
  if (!proc.pid) throw Error("missing fake PID");
  // Keep the fake alive on EOF. ChildProcess.kill() would set killed, masking
  // whether the stdin transition alone withdrew the positive observation.
  process.kill(proc.pid, "SIGSTOP");
  try {
    const finished = once(proc.stdin, "finish");
    proc.stdin.end();
    await finished;
    await report("withdrawn");
    expect(proc.exitCode).toBeNull();
    expect(proc.signalCode).toBeNull();
    await select("withdrawn");
  } finally {
    process.kill(proc.pid, "SIGCONT");
  }
});

it("never reports idle after a rejected start", async () => {
  const { start, select } = await fixture({ FAKE_REFUSE_RPC: "turn/start" });
  expect(await start("hello")).toMatchObject({ ok: false });
  await select("withdrawn");
});
