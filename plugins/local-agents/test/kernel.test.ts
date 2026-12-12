import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  deviceServiceFilesDigest,
  keyFingerprint,
  parseSignedApproval,
  type SignedStatement,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  createDb,
  createFakeAppKey,
  createLocalAccount,
  createOrg,
  FakeDialInMachine,
  fakeHostServiceHandler,
  type KernelRequest,
  type KernelSchemaDb,
  kernelDb,
  login,
  setFakeHostConsent,
  signInFakeMachine,
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  TEST_PASSWORD,
  type TestContainer,
  type TestKernel,
  testKernelConfig,
  waitFor,
  waitForEvent,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildUi } from "../build-ui.js";
import { toExternalEvents } from "../daemon/events.js";
import { serviceSpecLoader } from "../src/service.js";
import { fakeDeviceHello } from "./fixtures/fake-dial-in/hello.js";

/**
 * local-agents in one in-process kernel (api, worker and gateway roles), with a test device
 * provider over the dial-in channel (`fixtures/fake-dial-in`) whose fake machine answers the
 * device service ops like `capybara-device` (`fakeHostServiceHandler`) and stands in for the
 * daemon on `service.request`: the person's first message to Claude Code reaches the daemon as a
 * `start`, and what the daemon emits comes back as device events mirrored into the conversation.
 * The real daemon and CLIs are the end-to-end smoke's.
 */

const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const LOCAL_AGENTS = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const FAKE_DIAL_IN = fileURLToPath(new URL("./fixtures/fake-dial-in/index.ts", import.meta.url));
const PROTOCOL = DEVICE_DIAL_IN_PROTOCOL;
const SERVICE_ID = "local-agents.agents";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
const machines: FakeDialInMachine[] = [];

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis(), buildUi()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startTestKernel(
    testKernelConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [FAKE_DIAL_IN, LOCAL_AGENTS],
        roles: ["api", "worker", "gateway"],
        // the device sign-in hands out a connect URL derived from it (the test dials the port)
        http: { port: 0, publicUrl: "https://cap.example.com/" },
      },
    ),
    { resolveFrom: PLUGIN_DIR },
  );
}, 120_000);

afterAll(async () => {
  for (const m of machines) await m.close();
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

/** Signs `name` in and returns the session's Cookie header value (the device confirm needs it). */
async function sessionCookie(name: string): Promise<string> {
  const res = await k.http.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    headers: { "x-capybara-csrf": "1", "content-type": "application/json" },
    payload: JSON.stringify({ login: name, password: TEST_PASSWORD }),
  });
  expect(res.statusCode, res.body).toBe(200);
  const set = res.headers["set-cookie"];
  return (Array.isArray(set) ? set : [String(set)]).map((c) => c.split(";")[0]).join("; ");
}

const enable = async (req: KernelRequest, orgId: string, extension: string) => {
  const r = await req({
    method: "PUT",
    url: `/api/v1/orgs/${orgId}/extensions/${extension}`,
    payload: { enabled: true },
  });
  expect(r.statusCode, r.body).toBe(200);
};

const b64json = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64");

/** What the stand-in daemon received, and the device events it sends back. */
interface FakeDaemon {
  ops: Record<string, unknown>[];
}

/**
 * Connects a fake machine for the device: host service ops as `capybara-device` answers them,
 * and on `service.request` to the agents service a stand-in daemon whose `start` answers ok and
 * then emits the agent's reply as device events (`service.event` frames, numbered per service).
 */
async function connectMachine(credential: string, deviceId: string) {
  const daemon: FakeDaemon = { ops: [] };
  const machine = await FakeDialInMachine.connect({
    url: `ws://127.0.0.1:${k.port}/device/connect`,
    protocol: PROTOCOL,
    credential,
    hello: fakeDeviceHello(true),
  });
  machines.push(machine);
  let seq = 0;
  let frameId = 0;
  const emit = (body: Record<string, unknown>) =>
    machine.send({
      op: "service.event",
      name: SERVICE_ID,
      seq: ++seq,
      body: b64json({ ...body, epoch: "ep-kernel-test", id: ++frameId }),
    });
  const host = fakeHostServiceHandler(deviceId, "local-agents", () => ({}));
  // The service is already running on this revision. Starting the service is a separate signature.
  const spec = await serviceSpecLoader()();
  await host({
    op: "service.ensure",
    host: true,
    spec: { name: SERVICE_ID },
    filesDigest: deviceServiceFilesDigest(spec.files),
  });
  machine.onRequest(async (body) => {
    const b = body as Record<string, unknown>;
    if (b.op !== "service.request" || b.name !== SERVICE_ID) return host(body);
    const req = JSON.parse(Buffer.from(String(b.body), "base64").toString("utf8")) as Record<
      string,
      unknown
    >;
    // The fake machine receives the kernel bundle. Only call approvals go to the service.
    const approvals = Array.isArray(b.approvals)
      ? b.approvals.map((value) => parseSignedApproval(value)).filter((a) => !a.rememberOnly)
      : undefined;
    daemon.ops.push({ ...req, approvals });
    if (req.op === "detect" && req.background === true)
      queueMicrotask(() => {
        void emit({
          detect: [
            {
              kind: "claude",
              installed: true,
              version: "2.1.0",
              minVersion: "2.0",
              outdated: false,
              loggedIn: true,
              models: [{ id: "opus", label: "Opus" }],
              efforts: ["high"],
              modes: [
                { id: "default", label: "Default" },
                { id: "bypassPermissions", label: "Bypass" },
              ],
            },
          ],
        });
      });
    if (req.op === "start") {
      if (
        req.mode === "bypassPermissions" &&
        daemon.ops.filter((o) => o.op === "start").length === 1
      )
        return {
          ok: true,
          result: {
            body: b64json({
              ok: false,
              code: "start_signature_required",
              error: "This mode needs your signature",
            }),
          },
        };
      const conversationId = req.conversationId as string;
      // after the reply, as the daemon's outbox delivers them
      queueMicrotask(() => {
        void (async () => {
          await emit({ conversationId, state: "running" });
          await emit({
            conversationId,
            events: [
              {
                type: "external_message",
                payload: { messageId: "a1", role: "assistant", text: "Hi from Claude Code" },
              },
              { type: "external_turn", payload: { state: "ended" } },
            ],
          });
          await emit({ conversationId, state: "idle" });
        })();
      });
    }
    return { ok: true, result: { body: b64json({ ok: true }) } };
  });
  return { machine, daemon, emit };
}

describe("local-agents in a kernel", () => {
  let owner: KernelRequest;
  let ownerId: string;

  beforeAll(async () => {
    ownerId = await createLocalAccount(db, "owner");
    owner = await login(k, "owner");
  });

  async function addClaude(defaults: { mode?: string } = {}) {
    const orgId = await createOrg(owner, defaults.mode ? "Signed" : "Manual");
    await enable(owner, orgId, "fake-dial-in");
    await enable(owner, orgId, "local-agents");

    const signedIn = await signInFakeMachine(k, {
      orgId,
      session: await sessionCookie("owner"),
      provider: "fake-dial-in",
      protocol: PROTOCOL,
    });
    const { deviceId } = signedIn;
    setFakeHostConsent(deviceId, SERVICE_ID, true);
    const { daemon, emit } = await connectMachine(signedIn.credential, deviceId);
    // the plugin page adds agents (Task 6); here the row is written directly
    await sql`
      INSERT INTO plugin_local_agents.added_agents (org_id, account_id, device_id, kind, defaults)
      VALUES (${orgId}, ${ownerId}, ${deviceId}, 'claude',${JSON.stringify(defaults)})`.execute(
      raw,
    );

    const targets = await waitFor(async () => {
      const r = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversation-targets` });
      expect(r.statusCode, r.body).toBe(200);
      const list = (
        r.json() as {
          targets: {
            extension: string;
            target: { key: string; devices: { deviceId: string }[] };
          }[];
        }
      ).targets.filter((t) => t.extension === "local-agents");
      return list.length > 0 ? list : null;
    });
    expect(targets.map((t) => t.target.key)).toEqual(["claude"]);
    expect(targets[0]?.target.devices.map((d) => d.deviceId)).toEqual([deviceId]);
    // the first read asked for a background detect; its device event fills the cache
    const ready = await waitFor(async () => {
      const r = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/conversation-targets` });
      const t = (
        r.json() as {
          targets: { extension: string; target: { devices: Record<string, unknown>[] } }[];
        }
      ).targets.find((x) => x.extension === "local-agents");
      const d = t?.target.devices[0];
      return d?.ready === true ? d : null;
    });
    expect(ready).toMatchObject({
      deviceId,
      models: [{ id: "opus", label: { zh: "Opus", en: "Opus" } }],
      efforts: ["high"],
    });
    expect(daemon.ops.filter((o) => o.op === "detect")).toHaveLength(1);

    const message = { text: "hello there", clientMessageId: randomUUID() };
    const first = (retry = {}) =>
      owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/first-message`,
        payload: {
          target: { extension: "local-agents", targetKey: "claude" },
          deviceId,
          message,
          ...retry,
        },
      });
    return { orgId, deviceId, daemon, emit, first };
  }

  async function expectMirrored(orgId: string, conversationId: string) {
    const reply = await waitForEvent(
      db,
      conversationId,
      (e) => e.type === "external_message",
      30_000,
      "mirrored assistant message",
    );
    expect((reply.payload as { text: string }).text).toBe("Hi from Claude Code");
    // the last body mirrored is kept as (epoch, id) on the plugin's row
    await waitFor(async () => {
      const r = await sql<{ frame_epoch: string | null; last_frame_id: string | null }>`
        SELECT frame_epoch, last_frame_id FROM plugin_local_agents.conversations
        WHERE org_id = ${orgId} AND conversation_id = ${conversationId}`.execute(raw);
      const row = r.rows[0];
      return row?.frame_epoch === "ep-kernel-test" && Number(row.last_frame_id) >= 3;
    }, 30_000);
    await waitFor(async () => {
      const row = await db
        .selectFrom("conversations")
        .select("external_state")
        .where("id", "=", conversationId)
        .executeTakeFirst();
      return row?.external_state === "idle";
    }, 30_000);
  }

  it("the first message to an added Claude Code reaches the daemon and its reply is mirrored", async () => {
    const { orgId, daemon, first } = await addClaude();
    const created = await first();
    expect(created.statusCode, created.body).toBe(201);
    const conversationId = (created.json() as { conversation: { id: string } }).conversation.id;
    await expectMirrored(orgId, conversationId);
    expect(daemon.ops.filter((o) => o.op === "start")).toEqual([
      expect.objectContaining({
        op: "start",
        conversationId,
        kind: "claude",
        cwd: null,
        text: "hello there",
      }),
    ]);
  });

  it("a signed default start and permission answer reach the daemon after 409 retries", async () => {
    const { orgId, deviceId, daemon, emit, first } = await addClaude({ mode: "bypassPermissions" });
    const signer = await createFakeAppKey({ keyId: randomUUID() });
    const { key } = signer;
    await db
      .insertInto("account_signing_keys")
      .values({
        org_id: orgId,
        account_id: ownerId,
        key_id: key.keyId,
        kind: key.kind,
        alg: key.alg,
        client_name: key.clientName,
        public_key_spki: key.publicKeySpki,
      })
      .execute();
    await db
      .updateTable("device_machines")
      .set({
        pinned_keys: JSON.stringify([
          {
            keyId: key.keyId,
            clientName: key.clientName,
            fingerprint: await keyFingerprint(key.publicKeySpki),
          },
        ]),
        keys_revision: JSON.stringify({ epoch: "e1", revision: 1 }),
      })
      .where("device_id", "=", deviceId)
      .execute();
    const offered = await first();
    expect(offered.statusCode, offered.body).toBe(409);
    const { signingRequest, conversationId } = offered.json().error.details[0] as {
      signingRequest: { statement: SignedStatement; id: string };
      conversationId: string;
    };
    expect(signingRequest.statement.text?.en).toContain("beyond the project");
    expect(signingRequest.statement).toMatchObject({
      kind: "host-call",
      service: SERVICE_ID,
      scope: {
        modes: ["bypassPermissions"],
        roots: [`~/.capybara/workspace/${deviceId}`],
        initiators: ["person"],
      },
    });
    const sign = async (request: typeof signingRequest) => {
      const approval = await signer.sign(request.statement);
      const signed = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/signing-requests/${request.id}/assertion`,
        payload: approval,
      });
      expect(signed.statusCode, signed.body).toBe(204);
      return approval;
    };
    const approval = await sign(signingRequest);
    const retry = { conversationId, signingRequestId: signingRequest.id };
    expect((await first({ ...retry, signingRequestId: randomUUID() })).statusCode).toBe(422);
    const created = await first(retry);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().conversation.id).toBe(conversationId);
    expect((await first(retry)).statusCode).toBe(200);
    await waitForEvent(
      db,
      conversationId,
      (e) => e.type === "external_turn" && (e.payload as { state: string }).state === "failed",
      30_000,
      "failed start",
    );
    const ask = await waitForEvent(
      db,
      conversationId,
      (e) => e.type === "external_request",
      30_000,
      "new start approval",
    );
    const retryId = (ask.payload as { requestId: string }).requestId;
    const retryStart = (signingRequestId?: string) =>
      owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conversationId}/external-requests/${retryId}`,
        payload: { optionId: "start", signingRequestId },
      });
    const renewed = await retryStart();
    expect(renewed.statusCode, renewed.body).toBe(409);
    const fresh = renewed.json().error.details[0].signingRequest as typeof signingRequest;
    expect(fresh.id).not.toBe(signingRequest.id);
    expect(fresh.statement.scope).toMatchObject({
      requestId: retryId,
      modes: ["bypassPermissions"],
      roots: [`~/.capybara/workspace/${deviceId}`],
    });
    const freshApproval = await sign(fresh);
    expect((await retryStart(fresh.id)).statusCode).toBe(202);
    await expectMirrored(orgId, conversationId);
    const starts = daemon.ops.filter((o) => o.op === "start");
    expect(starts).toHaveLength(2);
    expect(starts[1]).toMatchObject({
      text: "hello there",
      messageId: starts[0]?.messageId,
      approvals: [freshApproval],
    });
    const start = daemon.ops.find((o) => o.op === "start");
    expect(start).toMatchObject({
      op: "start",
      conversationId,
      kind: "claude",
      mode: "bypassPermissions",
      approvals: [approval],
      text: "hello there",
    });
    await emit({
      conversationId,
      events: toExternalEvents(
        {
          type: "request",
          requestId: "r1",
          title: "Run tests?",
          command: "pnpm test",
          cwd: "/project",
          options: [
            { id: "allow", label: { en: "Allow", zh: "允许" } },
            { id: "allow-session", label: { en: "Allow for this session", zh: "本会话内都允许" } },
            { id: "deny", label: { en: "Deny", zh: "拒绝" } },
          ],
        },
        "claude",
      ),
    });
    await waitForEvent(
      db,
      conversationId,
      (e) =>
        e.type === "external_request" && (e.payload as { requestId: string }).requestId === "r1",
      30_000,
      "permission request",
    );
    const answer = (signingRequestId?: string, optionId = "allow") =>
      owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${conversationId}/external-requests/r1`,
        payload: { optionId, signingRequestId },
      });
    const sessionChallenge = await answer(undefined, "allow-session");
    expect(sessionChallenge.statusCode, sessionChallenge.body).toBe(409);
    const sessionRequest = sessionChallenge.json().error.details[0]
      .signingRequest as typeof signingRequest;
    expect(sessionRequest.statement.text?.en).toContain("Allow for this session");
    expect(sessionRequest.statement.text?.en).toContain("run pnpm test in /project");
    const challenge = await answer();
    expect(challenge.statusCode, challenge.body).toBe(409);
    const request = challenge.json().error.details[0].signingRequest as typeof signingRequest;
    expect(request.statement.text?.en).toContain("Allow once");
    expect(request.statement.text?.en).toContain("run pnpm test in /project");
    expect(request.statement.text?.en).not.toContain("for this session");
    expect(request.statement.scope).toMatchObject({
      conversationId,
      requestId: "r1",
      optionId: "allow",
    });
    expect((await answer(signingRequest.id)).statusCode).toBe(422);
    const grant = await sign(request);
    const accepted = await answer(request.id);
    expect(accepted.statusCode, accepted.body).toBe(202);
    expect(await waitFor(async () => daemon.ops.find((o) => o.op === "answer"))).toMatchObject({
      conversationId,
      requestId: "r1",
      optionId: "allow",
      approvals: [grant],
    });
  });
});
