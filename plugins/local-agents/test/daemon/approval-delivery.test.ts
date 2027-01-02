import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  EXTERNAL_EVENT_LIMITS,
  type ExternalEvent,
  externalReviewDigest,
  parseExternalEvents,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { batchEvents, toExternalEvents } from "../../daemon/events.js";
import type {
  AgentDetection,
  AgentKind,
  AgentRegistry,
  AnswerVerification,
  Driver,
  DriverSink,
  UsageReport,
} from "../../daemon/protocol.js";
import { createMirror } from "../../src/mirror.js";
import { createTarget } from "../../src/target.js";
import {
  enc,
  fakeCtx,
  detection as fixtureDetection,
  MAC,
  ME,
  MemStore,
  ORG,
  person,
  SPEC,
} from "../fixtures/mem.js";
import { admittedRequest, removeDir, startTestDaemon, turnEnded } from "./helpers.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function scriptedRegistry(
  run: (sink: DriverSink, turnId: string) => void,
  onAnswer?: (requestId: string, optionId: string, verify?: AnswerVerification) => boolean,
) {
  const answers: Array<{
    requestId: string;
    optionId: string;
    verify?: AnswerVerification | undefined;
  }> = [];
  const registry: AgentRegistry = {
    async detect(): Promise<AgentDetection[]> {
      return [];
    },
    async usage(): Promise<UsageReport> {
      return { unsupported: true, reason: "test" };
    },
    create(_kind: AgentKind, sink: DriverSink): Driver {
      return {
        async start(opts) {
          opts.checkTurn?.();
          sink({ type: "session", sessionId: "s1" });
          await Promise.resolve();
          run(sink, opts.messageId);
        },
        async send(_text, _interrupt, turn) {
          turn?.checkTurn?.();
        },
        async answer(requestId, optionId, verify) {
          answers.push({ requestId, optionId, verify });
          return onAnswer ? onAnswer(requestId, optionId, verify) : true;
        },
        async stop() {},
        async resume() {
          return true;
        },
      };
    },
  };
  return { registry, answers };
}

describe("daemon approval verification, batching, target forwarding, and mirror preservation", () => {
  it("refuses unbound, wrong-digest, and expired positive answers while keeping deny/cancel usable", async () => {
    const text = "Tool: Bash\nCommand: echo ok\nExecution cwd: /repo\nOptions:\n- allow (once)";
    const digest = externalReviewDigest(text);
    const { registry, answers } = scriptedRegistry((sink, turnId) => {
      sink(
        {
          type: "request",
          purpose: "approval",
          requestId: "req-live-1",
          title: "Allow Bash?",
          options: [
            { id: "allow", decision: "allow", label: { zh: "允许", en: "Allow" } },
            { id: "deny", decision: "deny", label: { zh: "拒绝", en: "Deny" } },
          ],
          review: {
            complete: true,
            text,
            reason: null,
            digest,
            missing: [],
            scopes: { allow: "once" },
          },
        },
        turnId,
      );
    });
    const d = await startTestDaemon({ registry });
    cleanups.push(async () => {
      await d.stop();
      removeDir(d.stateDir);
    });

    expect(
      await admittedRequest(d.socketPath, {
        op: "start",
        conversationId: "c-verify",
        kind: "claude",
        cwd: process.cwd(),
        text: "go",
        messageId: "m1",
      }),
    ).toEqual({ ok: true });
    await d.events.next((b) => b.conversationId === "c-verify" && b.state === "waiting");

    // 1. Legacy unbound allow (no digest / no expiresAt) -> refused, 0 callbacks
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-verify",
        requestId: "req-live-1",
        optionId: "allow",
      }),
    ).toMatchObject({ ok: false });

    // 2. Wrong digest -> refused, 0 callbacks
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-verify",
        requestId: "req-live-1",
        optionId: "allow",
        digest: "0".repeat(64),
        expiresAt: Date.now() + 60_000,
      }),
    ).toMatchObject({ ok: false });

    // 3. Expired delivery -> refused, 0 callbacks
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-verify",
        requestId: "req-live-1",
        optionId: "allow",
        digest,
        expiresAt: Date.now() - 1_000,
      }),
    ).toMatchObject({ ok: false });

    expect(answers).toEqual([]);

    // 4. Negative reply (deny) works without digest or expiry
    expect(
      await admittedRequest(d.socketPath, {
        op: "answer",
        conversationId: "c-verify",
        requestId: "req-live-1",
        optionId: "deny",
      }),
    ).toEqual({ ok: true });
    expect(answers).toHaveLength(1);
    expect(answers[0]?.optionId).toBe("deny");
  });

  it("emits parameter-free approval_unavailable and awaits user stop when non-cancellable approval has no usable options", async () => {
    const { registry, answers } = scriptedRegistry((sink, turnId) => {
      sink(
        {
          type: "request",
          purpose: "approval",
          requestId: "req-unavail-1",
          title: "Allow Bash?",
          options: [{ id: "allow", decision: "allow", label: { zh: "允许", en: "Allow" } }],
          review: {
            complete: false,
            text: null,
            reason: "capture_failed",
            digest: null,
            missing: [],
            scopes: {},
          },
        },
        turnId,
      );
    });
    const d = await startTestDaemon({ registry });
    cleanups.push(async () => {
      await d.stop();
      removeDir(d.stateDir);
    });

    expect(
      await admittedRequest(d.socketPath, {
        op: "start",
        conversationId: "c-unavail",
        kind: "claude",
        cwd: process.cwd(),
        text: "go",
        messageId: "m1",
      }),
    ).toEqual({ ok: true });

    const noticeBody = await d.events.next(
      (b) =>
        b.conversationId === "c-unavail" &&
        (b.events ?? []).some(
          (e) => e.type === "external_notice" && e.payload.code === "approval_unavailable",
        ),
    );
    const notice = noticeBody.events?.find((e) => e.type === "external_notice");
    expect(notice).toEqual({
      type: "external_notice",
      payload: { noticeId: expect.any(String), code: "approval_unavailable" },
    });
    expect(Object.keys((notice as { payload: Record<string, unknown> }).payload).sort()).toEqual([
      "code",
      "noticeId",
    ]);
    // No external_request was emitted
    const emittedRequests = d.events.bodies
      .filter((b) => b.conversationId === "c-unavail")
      .flatMap((b) => b.events ?? [])
      .filter((e) => e.type === "external_request");
    expect(emittedRequests).toEqual([]);

    // User stops the conversation cleanly
    expect(
      await admittedRequest(d.socketPath, { op: "stop", conversationId: "c-unavail" }),
    ).toEqual({ ok: true });
    await d.events.next(turnEnded("c-unavail"));
    expect(answers).toEqual([]);
  });

  it("refuses positive answer after stop or restart with persisted openRequests metadata only", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cla-rev-restart-"));
    cleanups.push(async () => removeDir(stateDir));
    const text =
      "Tool: Bash\nCommand: echo restart\nExecution cwd: /repo\nOptions:\n- allow (once)";
    const digest = externalReviewDigest(text);

    const firstRun = scriptedRegistry((sink, turnId) => {
      sink(
        {
          type: "request",
          purpose: "approval",
          requestId: "req-restart-1",
          title: "Allow Bash?",
          options: [
            { id: "allow", decision: "allow", label: { zh: "允许", en: "Allow" } },
            { id: "deny", decision: "deny", label: { zh: "拒绝", en: "Deny" } },
          ],
          review: {
            complete: true,
            text,
            reason: null,
            digest,
            missing: [],
            scopes: { allow: "once" },
          },
        },
        turnId,
      );
    });
    const d1 = await startTestDaemon({ stateDir, registry: firstRun.registry });
    await admittedRequest(d1.socketPath, {
      op: "start",
      conversationId: "c-r1",
      kind: "claude",
      cwd: process.cwd(),
      text: "go",
      messageId: "m1",
    });
    await d1.events.next((b) => b.conversationId === "c-r1" && b.state === "waiting");
    await d1.stop();

    const secondRun = scriptedRegistry(() => {});
    const d2 = await startTestDaemon({ stateDir, registry: secondRun.registry });
    cleanups.push(async () => d2.stop());
    await d2.events.next(
      (b) =>
        b.conversationId === "c-r1" &&
        (b.events ?? []).some((e) => e.type === "external_request_closed"),
    );
    expect(
      await admittedRequest(d2.socketPath, {
        op: "answer",
        conversationId: "c-r1",
        requestId: "req-restart-1",
        optionId: "allow",
        digest,
        expiresAt: Date.now() + 60_000,
      }),
    ).toMatchObject({ ok: false, code: "tree_gone" });
    expect(secondRun.answers).toEqual([]);
  });

  it("batches large reviewed events by serialized bytes and count without splitting any review", () => {
    const bigText = "A".repeat(60_000);
    const bigDigest = externalReviewDigest(bigText);
    const makeReviewEvent = (i: number): ExternalEvent => {
      const [ev] = toExternalEvents(
        {
          type: "request",
          purpose: "approval",
          requestId: `req-batch-${i}`,
          title: "Allow Bash?",
          options: [
            { id: "allow", decision: "allow", label: { zh: "允许", en: "Allow" } },
            { id: "deny", decision: "deny", label: { zh: "拒绝", en: "Deny" } },
          ],
          review: {
            complete: true,
            text: bigText,
            reason: null,
            digest: bigDigest,
            missing: [],
            scopes: { allow: "once" },
          },
        },
        { treeId: "tree-1", turnId: "turn-1" },
      );
      if (!ev) throw new Error("expected event");
      return ev;
    };

    const sixLarge = Array.from({ length: 6 }, (_, i) => makeReviewEvent(i));
    const batches = batchEvents(sixLarge);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toEqual(sixLarge);
    for (const batch of batches) {
      expect(() => parseExternalEvents(batch)).not.toThrow();
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(
        DEVICE_SERVICE_EVENT_MAX_BODY,
      );
      expect(batch.length).toBeLessThanOrEqual(EXTERNAL_EVENT_LIMITS.events);
      for (const ev of batch) {
        expect(ev.type).toBe("external_request");
        if (ev.type === "external_request") {
          expect(ev.payload.detail).toBeUndefined();
          expect(ev.payload.review?.text).toBe(bigText);
        }
      }
    }
  });

  it("forwards digest and expiresAt in target.answer and preserves review in mirror", async () => {
    const store = new MemStore();
    const now = Date.parse("2027-01-02T10:00:00Z");
    store.clock = () => now;
    const c = fakeCtx();
    const device = c.devices[0];
    if (!device) throw new Error("expected device");
    device.hostServiceStarts = [
      { service: "agents", state: "running", version: null, at: new Date(now).toISOString() },
    ];
    await store.saveDetect(
      { orgId: ORG, accountId: ME },
      MAC,
      [fixtureDetection("claude", { checkedAt: new Date(now).toISOString() })],
      60_000,
    );
    await store.recordConversation({
      orgId: ORG,
      accountId: ME,
      conversationId: "conv-1",
      deviceId: MAC,
      kind: "claude",
      options: { cwd: "/repo", mode: "manual" },
    });
    const target = createTarget({
      store,
      deviceAccess: c.deviceAccess,
      conversations: c.conversations,
      spec: async () => SPEC,
      log: c.log,
      now: () => new Date(now),
    });
    const mirror = createMirror({ store, conversations: c.conversations, log: c.log });

    const text = "Tool: Bash\nCommand: echo mirrored\nExecution cwd: /repo";
    const digest = externalReviewDigest(text);
    const expiresAt = now + 600_000;
    const reviewEvent: ExternalEvent = {
      type: "external_request",
      payload: {
        treeId: "tree-1",
        turnId: "turn-1",
        requestId: "req-1",
        purpose: "approval",
        title: "Allow Bash?",
        options: [
          { id: "allow", label: { zh: "允许", en: "Allow" }, answer: { decision: "allow" } },
          { id: "deny", label: { zh: "拒绝", en: "Deny" }, answer: { decision: "deny" } },
        ],
        review: {
          complete: true,
          text,
          reason: null,
          digest,
          missing: [],
          scopes: { allow: "once" },
        },
      },
    };
    await mirror({
      orgId: ORG,
      deviceId: MAC,
      accountId: ME,
      seq: 1,
      body: enc.encode(JSON.stringify({ conversationId: "conv-1", id: 1, events: [reviewEvent] })),
    });
    expect(c.mirrored).toEqual([
      { kind: "append", orgId: ORG, conversationId: "conv-1", events: [reviewEvent] },
    ]);

    c.answer(() => ({ ok: true }));
    await target.answer({
      orgId: ORG,
      accountId: ME,
      person: person(),
      config: {},
      signal: new AbortController().signal,
      conversationId: "conv-1",
      deviceId: MAC,
      requestId: "req-1",
      optionId: "allow",
      digest,
      expiresAt,
    });
    expect(c.requests.at(-1)?.body).toEqual({
      op: "answer",
      conversationId: "conv-1",
      requestId: "req-1",
      optionId: "allow",
      digest,
      expiresAt,
    });
  });
});
