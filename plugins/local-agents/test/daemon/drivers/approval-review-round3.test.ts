import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodexDriver, codexAsk } from "../../../daemon/drivers/codex.js";
import { fakeMachine, isRequest, Recorder, testLaunch, until } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

const THR_A = "11111111-1111-4111-8111-111111111111";
const THR_B = "22222222-2222-4222-8222-222222222222";
const TURN_T = "turn_T";
const futureExpiry = () => Date.now() + 60_000;

function readWireLines(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function classifyCodexWire(lines: Record<string, unknown>[]) {
  const responses = lines.filter((m) => m.method === undefined && m.result !== undefined);
  const positive: Record<string, unknown>[] = [];
  const negative: Record<string, unknown>[] = [];
  for (const m of responses) {
    const r = m.result as Record<string, unknown>;
    if (
      r.decision === "accept" ||
      r.decision === "acceptForSession" ||
      r.decision === "approved" ||
      r.decision === "approved_for_session" ||
      r.action === "accept"
    ) {
      positive.push(m);
    } else if (
      r.decision === "decline" ||
      r.decision === "cancel" ||
      r.decision === "abort" ||
      (typeof r.decision === "object" && r.decision !== null && "denied" in r.decision) ||
      r.action === "decline" ||
      r.action === "cancel"
    ) {
      negative.push(m);
    }
  }
  return { positive, negative };
}

function makeCodexPeer(
  frames: Array<Record<string, unknown>>,
  opts: {
    threadId?: string;
    turnId?: string;
    holdTurnStartReply?: boolean;
    failSteer?: boolean;
  } = {},
) {
  const machine = fakeMachine([]);
  const wirePath = join(machine.dir, "codex-wire.jsonl");
  const scriptPath = join(machine.dir, "codex");
  const threadId = opts.threadId ?? THR_A;
  const turnId = opts.turnId ?? TURN_T;
  const holdTurnStartReply = opts.holdTurnStartReply === true;
  const failSteer = opts.failSteer === true;
  const script = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write("codex-cli 0.171.0-alpha.13.2\\n");
  process.exit(0);
}
const wire = ${JSON.stringify(wirePath)};
const frames = ${JSON.stringify(frames)};
const threadId = ${JSON.stringify(threadId)};
const turnId = ${JSON.stringify(turnId)};
const holdTurnStartReply = ${JSON.stringify(holdTurnStartReply)};
const failSteer = ${JSON.stringify(failSteer)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
let turnSeq = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  appendFileSync(wire, JSON.stringify(m) + "\\n");
  if (m.method === "initialize") {
    send({ id: m.id, result: { userAgent: "fake", codexHome: "/nowhere", platformFamily: "unix", platformOs: "macos" } });
    return;
  }
  if (m.method === "account/read") {
    send({ id: m.id, result: { account: { type: "chatgpt", email: "person@example.test", planType: "pro", workspaceName: null }, userId: "u", requiresOpenaiAuth: true } });
    return;
  }
  if (m.method === "model/list") {
    send({ id: m.id, result: { data: [{ id: "gpt-fake", model: "gpt-fake", displayName: "GPT Fake", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }], nextCursor: null } });
    return;
  }
  if (m.method === "thread/start") {
    send({ id: m.id, result: { thread: { id: threadId, cwd: m.params.cwd, ephemeral: false }, model: "gpt-fake", cwd: m.params.cwd } });
    return;
  }
  if (m.method === "turn/start") {
    turnSeq += 1;
    const activeTurnId = turnSeq === 1 ? turnId : \`\${turnId}_\${turnSeq}\`;
    if (holdTurnStartReply && turnSeq === 1) {
      for (const f of frames) send(f);
      setTimeout(() => {
        send({ id: m.id, result: { turn: { id: activeTurnId, status: "inProgress", items: [] } } });
      }, 200);
    } else {
      send({ id: m.id, result: { turn: { id: activeTurnId, status: "inProgress", items: [] } } });
      if (turnSeq === 1) for (const f of frames) send(f);
    }
    return;
  }
  if (m.method === "turn/steer" && failSteer) {
    send({ id: m.id, error: { code: -32000, message: "steer refused" } });
    return;
  }
});
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  const rec = new Recorder();
  const driver = new CodexDriver({ env: machine.env }, rec.sink);
  cleanups.push(async () => {
    await driver.stop();
    machine.remove();
  });
  let childProc: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  const exitedReasons: string[] = [];
  const start = () =>
    driver.start({
      launch: {
        ...testLaunch,
        record(child) {
          childProc = child;
        },
        exited(reason) {
          exitedReasons.push(reason);
        },
      },
      initiator: "person",
      conversationId: "c1",
      cwd: machine.dir,
      text: "go",
      messageId: "m1",
      model: "gpt-fake",
      effort: "high",
      mode: "default",
    });
  return {
    threadId,
    turnId,
    driver,
    rec,
    start,
    exitedReasons,
    child: () => childProc,
    inject: (frame: Record<string, unknown>) => {
      if (!childProc) throw new Error("not started");
      childProc.stdout.emit("data", `${JSON.stringify(frame)}\n`);
    },
    injectRaw: (chunk: string) => {
      if (!childProc) throw new Error("not started");
      childProc.stdout.emit("data", chunk);
    },
    counts: () => classifyCodexWire(readWireLines(wirePath)),
    wire: () => readWireLines(wirePath),
  };
}

/** Feeds a >32 MiB valid JSON-RPC line in 64 KiB chunks to trigger readLines line-drop. */
function injectOverlongLine(injectRaw: (chunk: string) => void, itemId: string): void {
  const prefix = JSON.stringify({
    method: "item/started",
    params: {
      threadId: THR_A,
      turnId: TURN_T,
      item: {
        type: "fileChange",
        id: itemId,
        status: "inProgress",
        changes: [{ path: "huge.txt", kind: { type: "update" }, diff: "" }],
      },
    },
  });
  // Split right before the closing `""}]}}}` of diff and stream 33 MiB of 'A' in 64 KiB chunks.
  const marker = '"diff":""';
  const idx = prefix.lastIndexOf(marker);
  injectRaw(prefix.slice(0, idx + '"diff":"'.length));
  const chunk = "A".repeat(64 * 1024);
  for (let i = 0; i < 528; i += 1) {
    injectRaw(chunk);
  }
  injectRaw(`"${prefix.slice(idx + marker.length)}\n`);
}

describe("third review regressions: unified material-version state & network polish", () => {
  // Rule 4: Stream line drop marks turn file approvals lost & invalidates waiting file approvals,
  // while ordinary RPC errors do not, and command/network approvals stay unaffected.
  it("Rule 4: stream line drop fails closed on subsequent & waiting file approvals, ignores ordinary RPC errors, and keeps command/network working", async () => {
    // 1. Overlong (>32 MiB) started line dropped before approval -> fails closed (0 allows), deny works;
    //    command & network approvals in the same turn remain approvable.
    const peer1 = makeCodexPeer([]);
    await peer1.start();
    injectOverlongLine(peer1.injectRaw, "fc_33mb");
    peer1.inject({
      id: 101,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_33mb", grantRoot: "/repo" },
    });
    peer1.inject({
      id: 102,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        itemId: "cmd_after_drop",
        command: "echo ok",
        cwd: "/repo",
      },
    });
    peer1.inject({
      id: 103,
      method: "item/commandExecution/requestApproval",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        itemId: "net_after_drop",
        approvalId: "ap_net_drop",
        networkApprovalContext: { host: "example.org", protocol: "https" },
        availableDecisions: ["accept", "acceptForSession", "cancel"],
      },
    });
    await until(() => peer1.rec.events.filter(isRequest).length === 3);
    const [fileReq, cmdReq, netReq] = peer1.rec.events.filter(isRequest);
    expect(fileReq?.review?.complete).toBe(false);
    expect(fileReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );
    if (!fileReq) throw new Error("expected file approval request");
    // Deny still works on the failed-closed file approval
    expect(await peer1.driver.answer(fileReq.requestId, "decline")).toBe(true);
    await until(() => peer1.counts().negative.length === 1);

    // Command and network approvals are unaffected by stream line drop
    if (!cmdReq?.review?.complete || !netReq?.review?.complete) {
      throw new Error("expected command and network approvals to remain complete after line drop");
    }
    expect(
      await peer1.driver.answer(cmdReq.requestId, "accept", {
        decision: "allow",
        digest: cmdReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    expect(
      await peer1.driver.answer(netReq.requestId, "accept", {
        decision: "allow",
        digest: netReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer1.counts().positive.length === 2);

    // 2. Waiting file approval is invalidated immediately when a line drop occurs later in the turn
    const peer2 = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_wait",
            status: "inProgress",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+WAIT" }],
          },
        },
      },
      {
        id: 201,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_wait", grantRoot: "/repo" },
      },
    ]);
    await peer2.start();
    const waitReq = await peer2.rec.next(isRequest);
    if (!waitReq.review?.complete) throw new Error("expected complete");
    injectOverlongLine(peer2.injectRaw, "fc_huge_later");
    await until(() => peer2.counts().negative.length === 1);
    expect(peer2.rec.events).toContainEqual({
      type: "request_closed",
      requestId: waitReq.requestId,
      reason: "superseded",
    });
    expect(
      await peer2.driver.answer(waitReq.requestId, "accept", {
        decision: "allow",
        digest: waitReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer2.counts().positive).toHaveLength(0);

    // 3. Ordinary RPC error (refused turn/steer -> onLoss without line drop) does NOT poison file approvals
    const peer3 = makeCodexPeer([], { failSteer: true });
    await peer3.start();
    await peer3.driver.send("follow up", false, {
      messageId: "m2",
      checkSteer: () => undefined,
    });
    peer3.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_after_rpc_err",
          status: "inProgress",
          changes: [{ path: "b.ts", kind: { type: "update" }, diff: "+AFTER_RPC_ERR" }],
        },
      },
    });
    peer3.inject({
      id: 301,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_after_rpc_err", grantRoot: "/repo" },
    });
    const rpcErrReq = await peer3.rec.next(isRequest);
    if (!rpcErrReq.review?.complete) throw new Error("expected complete after ordinary RPC error");
    expect(rpcErrReq.review.text).toContain("+AFTER_RPC_ERR");
    expect(
      await peer3.driver.answer(rpcErrReq.requestId, "accept", {
        decision: "allow",
        digest: rpcErrReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer3.counts().positive.length === 1);
  });

  // Rule 5: started missing threadId or turnId records itemId as lost; foreign thread stays ignored;
  // complete event before turn/start ack still caches normally.
  it("Rule 5: marks started missing threadId or turnId as lost, ignores foreign thread, and caches complete event before turn/start ack", async () => {
    const peer = makeCodexPeer([
      // Missing threadId -> lost
      {
        method: "item/started",
        params: {
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_no_thread",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+NO_THR" }],
          },
        },
      },
      {
        id: 1,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_no_thread", grantRoot: "/repo" },
      },
      // Missing turnId -> lost
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          item: {
            type: "fileChange",
            id: "fc_no_turn",
            changes: [{ path: "b.ts", kind: { type: "update" }, diff: "+NO_TURN" }],
          },
        },
      },
      {
        id: 2,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_no_turn", grantRoot: "/repo" },
      },
      // Foreign thread (even with omitted turnId and colliding itemId) -> ignored
      {
        method: "item/started",
        params: {
          threadId: THR_B,
          item: {
            type: "fileChange",
            id: "fc_own_ok",
            changes: [{ path: "foreign.ts", kind: { type: "update" }, diff: "+FOREIGN" }],
          },
        },
      },
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_own_ok",
            changes: [{ path: "own.ts", kind: { type: "update" }, diff: "+OWN_MARK" }],
          },
        },
      },
      {
        id: 3,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_own_ok", grantRoot: "/repo" },
      },
    ]);
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 3);
    const [noThrReq, noTurnReq, ownOkReq] = peer.rec.events.filter(isRequest);

    expect(noThrReq?.review?.complete).toBe(false);
    expect(noThrReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );
    expect(noTurnReq?.review?.complete).toBe(false);
    expect(noTurnReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );

    if (!ownOkReq?.review?.complete) throw new Error("expected own_ok complete");
    expect(ownOkReq.review.text).toContain("+OWN_MARK");
    expect(
      await peer.driver.answer(ownOkReq.requestId, "accept", {
        decision: "allow",
        digest: ownOkReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 1);

    // Positive control: complete event arriving while active exists before turn/start ack still caches
    const preAckPeer = makeCodexPeer(
      [
        {
          method: "item/started",
          params: {
            threadId: THR_A,
            turnId: TURN_T,
            item: {
              type: "fileChange",
              id: "fc_pre_ack",
              changes: [{ path: "pre.ts", kind: { type: "update" }, diff: "+PRE_ACK_MARK" }],
            },
          },
        },
        {
          id: 4,
          method: "item/fileChange/requestApproval",
          params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_pre_ack", grantRoot: "/repo" },
        },
      ],
      { holdTurnStartReply: true },
    );
    const startPromise = preAckPeer.start();
    const preAckReq = await preAckPeer.rec.next(isRequest);
    if (!preAckReq.review?.complete) throw new Error("expected complete pre-ack patch");
    expect(preAckReq.review.text).toContain("+PRE_ACK_MARK");
    expect(
      await preAckPeer.driver.answer(preAckReq.requestId, "accept", {
        decision: "allow",
        digest: preAckReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await startPromise;
    await until(() => preAckPeer.counts().positive.length === 1);
  });

  // Rules 1 & 2: Material lifecycle sync (completed, late first started, patchUpdated,
  // resolved-before-change, completed-then-re-started, bounded completed markers).
  it("Rules 1 & 2: invalidates open approvals on any material version change, blocks post-completed approvals, allows re-started new approvals, and ignores already-resolved", async () => {
    // 1. started(+A) -> completed -> approval fails closed (0 allows);
    //    started(NUL) -> completed -> approval fails closed (0 allows).
    const peer1 = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_done_a",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+A" }],
          },
        },
      },
      {
        method: "item/completed",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: { type: "fileChange", id: "fc_done_a", status: "completed", changes: [] },
        },
      },
      {
        id: 1,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_done_a", grantRoot: "/repo" },
      },
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_done_nul",
            changes: [{ path: "b.ts", kind: { type: "update" }, diff: "+NUL\u0000BAD" }],
          },
        },
      },
      {
        method: "item/completed",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: { type: "fileChange", id: "fc_done_nul", status: "completed", changes: [] },
        },
      },
      {
        id: 2,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_done_nul", grantRoot: "/repo" },
      },
    ]);
    await peer1.start();
    await until(() => peer1.rec.events.filter(isRequest).length === 2);
    for (const req of peer1.rec.events.filter(isRequest)) {
      expect(req.review?.complete).toBe(false);
      expect(req.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(true);
    }
    expect(peer1.counts().positive).toHaveLength(0);

    // 2. started(+A) -> R -> completed -> old R is refused & closed;
    //    re-started(+B) -> old R still cannot approve; new R2 after re-started(+B) DOES approve!
    const peer2 = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_reuse",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+GEN1_A" }],
          },
        },
      },
      {
        id: 10,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_reuse", grantRoot: "/repo" },
      },
    ]);
    await peer2.start();
    const gen1Req = await peer2.rec.next(isRequest);
    if (!gen1Req.review?.complete) throw new Error("expected gen1 complete");
    peer2.inject({
      method: "item/completed",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: { type: "fileChange", id: "fc_reuse", status: "completed", changes: [] },
      },
    });
    await until(() => peer2.counts().negative.length === 1);
    expect(peer2.rec.events).toContainEqual({
      type: "request_closed",
      requestId: gen1Req.requestId,
      reason: "superseded",
    });
    peer2.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_reuse",
          changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+GEN2_B" }],
        },
      },
    });
    expect(
      await peer2.driver.answer(gen1Req.requestId, "accept", {
        decision: "allow",
        digest: gen1Req.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer2.counts().positive).toHaveLength(0);

    // Positive control: new approval after re-started(+B) works!
    peer2.inject({
      id: 11,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_reuse", grantRoot: "/repo" },
    });
    await until(() => peer2.rec.events.filter(isRequest).length === 2);
    const gen2Req = peer2.rec.events.filter(isRequest)[1];
    if (!gen2Req?.review?.complete) throw new Error("expected gen2 complete");
    expect(gen2Req.review.text).toContain("+GEN2_B");
    expect(
      await peer2.driver.answer(gen2Req.requestId, "accept", {
        decision: "allow",
        digest: gen2Req.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer2.counts().positive.length === 1);

    // 3. Approval arrives BEFORE first started(+B) -> late started invalidates R (refused & closed)
    const peer3 = makeCodexPeer([
      {
        id: 20,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_late", grantRoot: "/repo" },
      },
    ]);
    await peer3.start();
    const lateReq = await peer3.rec.next(isRequest);
    if (!lateReq.review?.complete) throw new Error("expected complete (missing diff)");
    peer3.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_late",
          changes: [{ path: "late.ts", kind: { type: "update" }, diff: "+LATE_B" }],
        },
      },
    });
    await until(() => peer3.counts().negative.length === 1);
    expect(
      await peer3.driver.answer(lateReq.requestId, "accept", {
        decision: "allow",
        digest: lateReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer3.counts().positive).toHaveLength(0);

    // 4. item/fileChange/patchUpdated(+B) invalidates open approval R (refused & closed)
    const peer4 = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_patch_upd",
            changes: [{ path: "p.ts", kind: { type: "update" }, diff: "+BEFORE_UPD" }],
          },
        },
      },
      {
        id: 30,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_patch_upd", grantRoot: "/repo" },
      },
    ]);
    await peer4.start();
    const updReq = await peer4.rec.next(isRequest);
    if (!updReq.review?.complete) throw new Error("expected complete");
    peer4.inject({
      method: "item/fileChange/patchUpdated",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        itemId: "fc_patch_upd",
        changes: [{ path: "p.ts", kind: { type: "update" }, diff: "+AFTER_UPD" }],
      },
    });
    await until(() => peer4.counts().negative.length === 1);
    expect(peer4.rec.events).toContainEqual({
      type: "request_closed",
      requestId: updReq.requestId,
      reason: "superseded",
    });
    expect(
      await peer4.driver.answer(updReq.requestId, "accept", {
        decision: "allow",
        digest: updReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer4.counts().positive).toHaveLength(0);

    // 5. Already serverRequest/resolved before material change sends 0 refusals on wire
    const peer5 = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_res",
            changes: [{ path: "r.ts", kind: { type: "update" }, diff: "+RES_A" }],
          },
        },
      },
      {
        id: 40,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_res", grantRoot: "/repo" },
      },
    ]);
    await peer5.start();
    const resReq = await peer5.rec.next(isRequest);
    peer5.inject({
      method: "serverRequest/resolved",
      params: { threadId: THR_A, requestId: 40 },
    });
    expect(peer5.rec.events).toContainEqual({
      type: "request_closed",
      requestId: resReq.requestId,
      reason: "cancelled",
    });
    peer5.inject({
      method: "item/completed",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: { type: "fileChange", id: "fc_res", status: "completed", changes: [] },
      },
    });
    peer5.inject({
      method: "item/fileChange/patchUpdated",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        itemId: "fc_res",
        changes: [{ path: "r.ts", kind: { type: "update" }, diff: "+RES_B" }],
      },
    });
    expect(peer5.counts().negative).toHaveLength(0);
    expect(peer5.counts().positive).toHaveLength(0);

    // 6. Bounded completed marker cap (> 256 completed fileChange items) bounds map size and fails closed
    const manyCompleted: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 260; i += 1) {
      manyCompleted.push({
        method: "item/completed",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: { type: "fileChange", id: `fc_c_${i}`, status: "completed", changes: [] },
        },
      });
    }
    manyCompleted.push(
      {
        id: 50,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_c_259", grantRoot: "/repo" },
      },
      {
        id: 51,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_unseen_after_cap",
          fileChanges: { "x.ts": { diff: "+X" } },
        },
      },
    );
    const peer6 = makeCodexPeer(manyCompleted);
    await peer6.start();
    await until(() => peer6.rec.events.filter(isRequest).length === 2);
    for (const req of peer6.rec.events.filter(isRequest)) {
      expect(req.review?.complete).toBe(false);
      expect(req.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(true);
    }
    expect(
      (peer6.driver as unknown as { fileChanges: { states: Map<string, unknown> } }).fileChanges
        .states.size,
    ).toBeLessThanOrEqual(256);

    // 7. Defense-in-depth: answer() rejects if frozen materialVersion diverges from current state
    const peer7 = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_ver_guard",
            changes: [{ path: "v.ts", kind: { type: "update" }, diff: "+V1" }],
          },
        },
      },
      {
        id: 60,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_ver_guard", grantRoot: "/repo" },
      },
    ]);
    await peer7.start();
    const verReq = await peer7.rec.next(isRequest);
    if (!verReq.review?.complete) throw new Error("expected complete");
    (
      peer7.driver as unknown as {
        fileChanges: { markTurnLost: () => void };
      }
    ).fileChanges.markTurnLost();
    expect(
      await peer7.driver.answer(verReq.requestId, "accept", {
        decision: "allow",
        digest: verReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(false);
    expect(peer7.counts().positive).toHaveLength(0);
  });

  // Rule 3: lost overrides inline; conflicting inline vs cache fails closed; matching inline+cache approves once;
  // inline-only with no cache approves normally.
  it("Rule 3: lost overrides inline, conflicting inline/cache fails closed, matching inline/cache & inline-only approve", async () => {
    const peer = makeCodexPeer([
      // 1. Cached lost (NUL) + inline +A -> MUST fail closed (0 allows)
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_lost_inline",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+BAD\u0000NUL" }],
          },
        },
      },
      {
        id: 1,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_lost_inline",
          changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+INLINE_A" }],
        },
      },
      // 2. Cached +B + conflicting inline map +A -> MUST fail closed (0 allows)
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_conflict_map",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+CACHED_B" }],
          },
        },
      },
      {
        id: 2,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_conflict_map",
          fileChanges: { "a.ts": { diff: "+INLINE_A" } },
        },
      },
      // 3. Cached +B + conflicting inline array +A -> MUST fail closed (0 allows)
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_conflict_arr",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+CACHED_B" }],
          },
        },
      },
      {
        id: 3,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_conflict_arr",
          changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+INLINE_A" }],
        },
      },
      // 3b. Cached +A + inline array with unexpected extra field -> MUST fail closed (strictKeys)
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_extra_key",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+SAME_BUT_EXTRA" }],
          },
        },
      },
      {
        id: 31,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_extra_key",
          changes: [
            { path: "a.ts", kind: { type: "update" }, diff: "+SAME_BUT_EXTRA", extra: "hidden" },
          ],
        },
      },
      // 4. Positive control: Cached +SAME + matching inline array (reordered keys) -> complete, single copy, approves!
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_match",
            changes: [
              { path: "m.ts", kind: { type: "update", move_path: null }, diff: "+SAME_OK" },
            ],
          },
        },
      },
      {
        id: 4,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_match",
          changes: [{ diff: "+SAME_OK", kind: { move_path: null, type: "update" }, path: "m.ts" }],
        },
      },
      // 5. Positive control: No cache (none) + inline only -> complete, approves!
      {
        id: 5,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_inline_only",
          fileChanges: { "only.ts": { diff: "+ONLY_INLINE" } },
        },
      },
    ]);
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 6);
    const [lostReq, confMapReq, confArrReq, extraKeyReq, matchReq, inlineOnlyReq] =
      peer.rec.events.filter(isRequest);

    for (const blocked of [lostReq, confMapReq, confArrReq, extraKeyReq]) {
      expect(blocked?.review?.complete).toBe(false);
      expect(blocked?.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
        true,
      );
    }

    if (!matchReq?.review?.complete || !inlineOnlyReq?.review?.complete) {
      throw new Error("expected matching inline+cache and inline-only to be complete");
    }
    expect(matchReq.review.missing).toEqual([]);
    expect(matchReq.review.text.split("+SAME_OK").length - 1).toBe(1);
    expect(inlineOnlyReq.review.missing).toEqual([]);
    expect(inlineOnlyReq.review.text).toContain("+ONLY_INLINE");

    expect(
      await peer.driver.answer(matchReq.requestId, "accept", {
        decision: "allow",
        digest: matchReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    expect(
      await peer.driver.answer(inlineOnlyReq.requestId, "accept", {
        decision: "allow",
        digest: inlineOnlyReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 2);
  });

  // Rule 6: Automatic refusal write failure (destroyed stdin returning false & sync write throw)
  // emits single request_closed("cancelled"), single turn("failed") even after child close, ends wait.
  it("Rule 6: automatic refusal write failure closes once (cancelled), fails turn once even after close, and ends wait", async () => {
    for (const mode of ["destroyed", "throw"] as const) {
      const peer = makeCodexPeer([
        {
          method: "item/started",
          params: {
            threadId: THR_A,
            turnId: TURN_T,
            item: {
              type: "fileChange",
              id: "fc_auto_fail",
              changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+OLD" }],
            },
          },
        },
        {
          id: 1,
          method: "item/fileChange/requestApproval",
          params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_auto_fail", grantRoot: "/repo" },
        },
      ]);
      await peer.start();
      const req = await peer.rec.next(isRequest);
      const child = peer.child();
      if (!child) throw new Error("expected child");
      if (mode === "destroyed") {
        child.stdin.destroy();
      } else {
        child.stdin.write = () => {
          throw new Error("EPIPE");
        };
      }
      peer.inject({
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_auto_fail",
            changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+NEW" }],
          },
        },
      });
      // Simulate child process later emitting close
      child.emit("close", 1, null);

      const closed = peer.rec.events.filter(
        (e) => e.type === "request_closed" && e.requestId === req.requestId,
      );
      expect(closed).toEqual([
        { type: "request_closed", requestId: req.requestId, reason: "cancelled" },
      ]);
      const turns = peer.rec.events.filter((e) => e.type === "turn");
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ type: "turn", state: "failed" });
      expect(peer.counts().positive).toHaveLength(0);
      expect(peer.counts().negative).toHaveLength(0);
      expect(await peer.driver.answer(req.requestId, "decline")).toBe(false);
    }
  });

  // Network approval polish: "本轮允许" button, separate host/protocol (no URL concat),
  // explicit port-not-provided note, strict protocol allowlist (http/https/socks5Tcp/socks5Udp).
  it("Network polish: labels first button 本轮允许, separates host & protocol with port note, and blocks unknown protocols", async () => {
    for (const protocol of ["http", "https", "socks5Tcp", "socks5Udp"] as const) {
      const ask = codexAsk("item/commandExecution/requestApproval", {
        threadId: THR_A,
        turnId: TURN_T,
        itemId: `net_${protocol}`,
        approvalId: `ap_${protocol}`,
        networkApprovalContext: { host: "example.org", protocol },
        availableDecisions: ["accept", "acceptForSession", "cancel"],
      });
      if (!ask?.review?.complete) throw new Error(`expected complete for ${protocol}`);
      expect(ask.review.missing).toEqual([]);
      expect(ask.options.map((o) => o.id)).toEqual(["accept", "accept-session", "abort"]);
      expect(ask.options[0]?.label.zh).toBe("本轮允许");
      expect(ask.options[0]?.label.en).toMatch(/turn/i);
      expect(ask.review.text).toContain("example.org");
      expect(ask.review.text).toContain(protocol);
      expect(ask.review.text).not.toContain(`${protocol}://example.org`);
      expect(ask.review.text).toMatch(/port.*not provided/i);
    }

    for (const badProto of ["unknown", "ftp", "ws", "HTTPS", "socks5_tcp", ""]) {
      const ask = codexAsk("item/commandExecution/requestApproval", {
        threadId: THR_A,
        turnId: TURN_T,
        itemId: `net_bad_${badProto}`,
        approvalId: `ap_bad_${badProto}`,
        networkApprovalContext: { host: "example.org", protocol: badProto },
        availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
      });
      if (!ask?.review?.complete) throw new Error(`expected review for ${badProto}`);
      expect(ask.review.missing).toContain("target");
      expect(ask.options.map((o) => o.id)).toEqual(["decline", "abort"]);
      expect(ask.review.scopes).toEqual({});
    }

    // Positive control on wire: normal patch + 205 commands + normal network approval all approve
    const frames: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 205; i += 1) {
      frames.push(
        {
          method: "item/started",
          params: {
            threadId: THR_A,
            turnId: TURN_T,
            item: { type: "commandExecution", id: `cmd_${i}`, command: `echo ${i}`, cwd: "/repo" },
          },
        },
        {
          method: "item/completed",
          params: {
            threadId: THR_A,
            turnId: TURN_T,
            item: { type: "commandExecution", id: `cmd_${i}`, status: "completed", exitCode: 0 },
          },
        },
      );
    }
    frames.push(
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_after_205",
            changes: [{ path: "ok.ts", kind: { type: "update" }, diff: "+OK_205" }],
          },
        },
      },
      {
        id: 1,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_after_205", grantRoot: "/repo" },
      },
      {
        id: 2,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "net_ok",
          approvalId: "ap_ok",
          networkApprovalContext: { host: "api.example.org", protocol: "https" },
          availableDecisions: ["accept", "acceptForSession", "cancel"],
        },
      },
    );
    const peer = makeCodexPeer(frames);
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 2);
    const [fcReq, netReq] = peer.rec.events.filter(isRequest);
    if (!fcReq?.review?.complete || !netReq?.review?.complete) {
      throw new Error("expected both positive controls complete");
    }
    expect(netReq.options[0]?.label.zh).toBe("本轮允许");
    expect(
      await peer.driver.answer(fcReq.requestId, "accept", {
        decision: "allow",
        digest: fcReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    expect(
      await peer.driver.answer(netReq.requestId, "accept", {
        decision: "allow",
        digest: netReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 2);
  });
});

describe("fourth review regressions: completed eviction & modern approval required fields", () => {
  it("Fix 1: 300 sequential file items approve, pending item survives 257th completion, evicted old item fails closed until re-started, lost stays un-evicted, and real line drop still invalidates until next turn", async () => {
    const peer = makeCodexPeer([]);
    await peer.start();

    // 1. Seed one lost item (must never be evicted by completed overflow) and one open approval
    //    that stays waiting across the 257th completion.
    peer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_lost_sticky",
          changes: [{ path: "nul.ts", kind: { type: "update" }, diff: "+BAD\u0000NUL" }],
        },
      },
    });
    peer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_keep_open",
          changes: [{ path: "open.ts", kind: { type: "update" }, diff: "+KEEP_OPEN" }],
        },
      },
    });
    peer.inject({
      id: 1,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_keep_open", grantRoot: "/repo" },
    });
    const openReq = await peer.rec.next(isRequest);
    if (!openReq.review?.complete) throw new Error("expected fc_keep_open complete");

    // 2. Run 300 distinct file items sequentially: started -> approve -> completed
    let reqCount = 1;
    for (let i = 0; i < 300; i += 1) {
      const itemId = `fc_seq_${i}`;
      peer.inject({
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: itemId,
            changes: [{ path: `f${i}.ts`, kind: { type: "update" }, diff: `+SEQ_${i}` }],
          },
        },
      });
      peer.inject({
        id: 100 + i,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, itemId, grantRoot: "/repo" },
      });
      reqCount += 1;
      const req = peer.rec.events.filter(isRequest)[reqCount - 1];
      if (!req?.review?.complete) {
        throw new Error(`expected item ${i} complete, got ${JSON.stringify(req?.review)}`);
      }
      expect(
        await peer.driver.answer(req.requestId, "accept", {
          decision: "allow",
          digest: req.review.digest,
          expiresAt: futureExpiry(),
        }),
      ).toBe(true);
      peer.inject({
        method: "item/completed",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: { type: "fileChange", id: itemId, status: "completed", changes: [] },
        },
      });
    }

    // Waiting item survived past 257th completion and can still be approved
    expect(
      peer.rec.events.filter(
        (e) => e.type === "request_closed" && e.requestId === openReq.requestId,
      ),
    ).toHaveLength(0);
    expect(
      await peer.driver.answer(openReq.requestId, "accept", {
        decision: "allow",
        digest: openReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 301);

    // Bounded memory: completed entries capped at 256 + 1 sticky lost + 1 open = <= 258
    const cacheSize = (peer.driver as unknown as { fileChanges: { states: Map<string, unknown> } })
      .fileChanges.states.size;
    expect(cacheSize).toBeLessThanOrEqual(258);

    // Sticky lost item was NOT evicted by completed overflow (even if re-started without completed)
    peer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_lost_sticky",
          changes: [{ path: "nul.ts", kind: { type: "update" }, diff: "+CLEAN_RETRY" }],
        },
      },
    });
    peer.inject({
      id: 500,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_lost_sticky", grantRoot: "/repo" },
    });
    reqCount += 1;
    const stickyReq = peer.rec.events.filter(isRequest)[reqCount - 1];
    expect(stickyReq?.review?.complete).toBe(false);
    expect(stickyReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );

    // 3. Evicted old item (fc_seq_0) arriving again fails closed (even with inline content), deny works
    // Stray patchUpdated on evicted fc_seq_0 (without re-started) must NOT resurrect it
    peer.inject({
      method: "item/fileChange/patchUpdated",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        itemId: "fc_seq_0",
        changes: [{ path: "f0.ts", kind: { type: "update" }, diff: "+SNEAKY_UPD" }],
      },
    });
    peer.inject({
      id: 5001,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_seq_0", grantRoot: "/repo" },
    });
    reqCount += 1;
    const patchUpdEvictedReq = peer.rec.events.filter(isRequest)[reqCount - 1];
    expect(patchUpdEvictedReq?.review?.complete).toBe(false);
    expect(
      patchUpdEvictedReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel"),
    ).toBe(true);
    peer.inject({
      id: 501,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        itemId: "fc_seq_0",
        fileChanges: { "f0.ts": { diff: "+STALE_INLINE" } },
      },
    });
    reqCount += 1;
    const evictedReq = peer.rec.events.filter(isRequest)[reqCount - 1];
    if (!evictedReq) throw new Error("expected evicted request");
    expect(evictedReq.review?.complete).toBe(false);
    expect(evictedReq.review?.reason).toBe("capture_failed");
    expect(evictedReq.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );
    expect(await peer.driver.answer(evictedReq.requestId, "decline")).toBe(true);
    await until(() => peer.counts().negative.length === 1);
    expect(peer.counts().positive).toHaveLength(301);

    // Re-started evicted item works normally and approves
    peer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_seq_0",
          changes: [{ path: "f0.ts", kind: { type: "update" }, diff: "+RESTARTED_0" }],
        },
      },
    });
    peer.inject({
      id: 502,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_seq_0", grantRoot: "/repo" },
    });
    reqCount += 1;
    const restartedReq = peer.rec.events.filter(isRequest)[reqCount - 1];
    if (!restartedReq?.review?.complete) throw new Error("expected re-started fc_seq_0 complete");
    expect(restartedReq.review.text).toContain("+RESTARTED_0");
    expect(
      await peer.driver.answer(restartedReq.requestId, "accept", {
        decision: "allow",
        digest: restartedReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 302);

    // 4. Real stream line drop after completed overflow STILL invalidates waiting & future file approvals
    peer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_before_drop",
          changes: [{ path: "d.ts", kind: { type: "update" }, diff: "+BEFORE_DROP" }],
        },
      },
    });
    peer.inject({
      id: 503,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_before_drop", grantRoot: "/repo" },
    });
    reqCount += 1;
    const beforeDropReq = peer.rec.events.filter(isRequest)[reqCount - 1];
    if (!beforeDropReq?.review?.complete) throw new Error("expected beforeDropReq complete");
    const negBeforeDrop = peer.counts().negative.length;
    injectOverlongLine(peer.injectRaw, "fc_33mb_after_evict");
    await until(() => peer.counts().negative.length === negBeforeDrop + 1);
    expect(peer.rec.events).toContainEqual({
      type: "request_closed",
      requestId: beforeDropReq.requestId,
      reason: "superseded",
    });

    peer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_T,
        item: {
          type: "fileChange",
          id: "fc_after_drop",
          changes: [{ path: "after.ts", kind: { type: "update" }, diff: "+AFTER_DROP" }],
        },
      },
    });
    peer.inject({
      id: 504,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_T, itemId: "fc_after_drop", grantRoot: "/repo" },
    });
    reqCount += 1;
    const afterDropReq = peer.rec.events.filter(isRequest)[reqCount - 1];
    expect(afterDropReq?.review?.complete).toBe(false);
    expect(
      afterDropReq?.options.every((o) => o.decision === "deny" || o.decision === "cancel"),
    ).toBe(true);

    // 5. Next turn clears completedEvicted & turnLostReason and approves cleanly again
    peer.inject({
      method: "turn/completed",
      params: { threadId: THR_A, turn: { id: TURN_T, status: "completed", items: [] } },
    });
    expect((await peer.rec.turn(1)).state).toBe("ended");

    await peer.driver.send("next turn", false, { messageId: "m2" });
    const TURN_2 = `${TURN_T}_2`;
    peer.inject({
      method: "item/started",
      params: {
        threadId: THR_A,
        turnId: TURN_2,
        item: {
          type: "fileChange",
          id: "fc_turn2",
          changes: [{ path: "t2.ts", kind: { type: "update" }, diff: "+TURN2_OK" }],
        },
      },
    });
    peer.inject({
      id: 600,
      method: "item/fileChange/requestApproval",
      params: { threadId: THR_A, turnId: TURN_2, itemId: "fc_turn2", grantRoot: "/repo" },
    });
    reqCount += 1;
    const turn2Req = peer.rec.events.filter(isRequest)[reqCount - 1];
    if (!turn2Req?.review?.complete) throw new Error("expected turn2 approval complete");
    expect(turn2Req.review.text).toContain("+TURN2_OK");
    expect(
      await peer.driver.answer(turn2Req.requestId, "accept", {
        decision: "allow",
        digest: turn2Req.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 303);

    // Inline-only approval in Turn 2 also succeeds (proving completedEvicted was cleared on turn end)
    peer.inject({
      id: 601,
      method: "item/fileChange/requestApproval",
      params: {
        threadId: THR_A,
        turnId: TURN_2,
        itemId: "fc_turn2_inline",
        fileChanges: { "t2i.ts": { diff: "+TURN2_INLINE" } },
      },
    });
    reqCount += 1;
    const turn2InlineReq = peer.rec.events.filter(isRequest)[reqCount - 1];
    if (!turn2InlineReq?.review?.complete) {
      throw new Error("expected turn2 inline-only approval complete after completedEvicted reset");
    }
    expect(
      await peer.driver.answer(turn2InlineReq.requestId, "accept", {
        decision: "allow",
        digest: turn2InlineReq.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 304);

    // 6. Unlike completed eviction, >256 lost markers still fail the whole turn closed
    const lostOverflowFrames: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 260; i += 1) {
      lostOverflowFrames.push({
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: `fc_lost_${i}`,
            changes: [{ path: `l${i}.ts`, kind: { type: "update" }, diff: "bad\u0000diff" }],
          },
        },
      });
    }
    lostOverflowFrames.push(
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_clean_after_260_lost",
            changes: [{ path: "ok.ts", kind: { type: "update" }, diff: "+CLEAN" }],
          },
        },
      },
      {
        id: 700,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          itemId: "fc_clean_after_260_lost",
          grantRoot: "/repo",
        },
      },
    );
    const lostOverPeer = makeCodexPeer(lostOverflowFrames);
    await lostOverPeer.start();
    const lostOverReq = await lostOverPeer.rec.next(isRequest);
    expect(lostOverReq.review?.complete).toBe(false);
    expect(lostOverReq.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(
      true,
    );
  });

  it("Fix 2: modern fileChange approval missing threadId, turnId, or itemId fails closed (deny works), while legacy v1 applyPatchApproval still approves", async () => {
    const peer = makeCodexPeer([
      {
        method: "item/started",
        params: {
          threadId: THR_A,
          turnId: TURN_T,
          item: {
            type: "fileChange",
            id: "fc_nul_cached",
            changes: [{ path: "bad.ts", kind: { type: "update" }, diff: "+NUL\u0000BYPASS" }],
          },
        },
      },
      // Missing threadId
      {
        id: 1,
        method: "item/fileChange/requestApproval",
        params: { turnId: TURN_T, itemId: "fc_nul_cached", grantRoot: "/repo" },
      },
      // Missing turnId
      {
        id: 2,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, itemId: "fc_nul_cached", grantRoot: "/repo" },
      },
      // Missing itemId
      {
        id: 3,
        method: "item/fileChange/requestApproval",
        params: { threadId: THR_A, turnId: TURN_T, grantRoot: "/repo" },
      },
      // Legacy v1 positive control (no turnId / itemId in v1 protocol)
      {
        id: 4,
        method: "applyPatchApproval",
        params: {
          conversationId: THR_A,
          callId: "call_v1",
          fileChanges: {
            "v1.ts": { type: "update", unified_diff: "+V1_LEGACY_OK", move_path: null },
          },
        },
      },
    ]);
    await peer.start();
    await until(() => peer.rec.events.filter(isRequest).length === 4);
    const [noThr, noTurn, noItem, legacyV1] = peer.rec.events.filter(isRequest);

    for (const bad of [noThr, noTurn, noItem]) {
      if (!bad) throw new Error("expected request");
      expect(bad.review?.complete).toBe(false);
      expect(bad.review?.reason).toBe("capture_failed");
      expect(bad.options.every((o) => o.decision === "deny" || o.decision === "cancel")).toBe(true);
      // Deny must still work on all three
      expect(await peer.driver.answer(bad.requestId, "decline")).toBe(true);
    }
    await until(() => peer.counts().negative.length === 3);
    expect(peer.counts().positive).toHaveLength(0);

    // Legacy v1 applyPatchApproval approves cleanly
    if (!legacyV1?.review?.complete)
      throw new Error("expected legacy v1 applyPatchApproval complete");
    expect(legacyV1.review.text).toContain("+V1_LEGACY_OK");
    expect(
      await peer.driver.answer(legacyV1.requestId, "accept", {
        decision: "allow",
        digest: legacyV1.review.digest,
        expiresAt: futureExpiry(),
      }),
    ).toBe(true);
    await until(() => peer.counts().positive.length === 1);
  });
});
