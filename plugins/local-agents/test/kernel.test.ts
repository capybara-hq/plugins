import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  deviceServiceFilesDigest,
  parseRefresh,
  parseServiceAdmission,
  parseTreeStop,
  type ServiceAdmission,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import {
  createDb,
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
import { FakeRegistry } from "../daemon/fake-driver.js";
import { serviceSpecLoader } from "../src/service.js";
import { rawRequest, removeDir, startTestDaemon, type TestDaemon } from "./daemon/helpers.js";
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
const services: TestDaemon[] = [];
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
  for (const s of services) {
    await s.stop();
    removeDir(s.stateDir);
  }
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
  const service = await startTestDaemon({
    registry: new FakeRegistry(),
    onEvent: (body) => {
      machine.send({ op: "service.event", name: SERVICE_ID, seq: ++seq, body: b64json(body) });
    },
  });
  services.push(service);
  const host = fakeHostServiceHandler(deviceId, "local-agents", () => ({}));
  // The service is already running on this revision. Only the machine can attest to the running files.
  const spec = await serviceSpecLoader()();
  await host({
    op: "service.ensure",
    host: true,
    spec: { name: SERVICE_ID },
    filesDigest: deviceServiceFilesDigest(spec.files),
  });
  machine.onRequest(async (body) => {
    const b = body as Record<string, unknown>;
    if (b.op === "stopTree" || b.op === "refreshDeadline") {
      const control =
        b.op === "stopTree"
          ? { kind: b.op, ...parseTreeStop(b.args) }
          : { kind: b.op, ...parseRefresh(b.args) };
      return rawRequest(service.socketPath, undefined, control);
    }
    if (b.op !== "service.request" || b.name !== SERVICE_ID) return host(body);
    const payload = Buffer.from(String(b.body), "base64").toString("utf8");
    const req = JSON.parse(payload);
    const admission = b.admission === undefined ? undefined : parseServiceAdmission(b.admission);
    daemon.ops.push({ ...req, admission });
    const reply = await rawRequest(service.socketPath, payload, admission);
    return { ok: true, result: { body: b64json(reply) } };
  });
  return { machine, daemon };
}

describe("local-agents in a kernel", () => {
  let owner: KernelRequest;
  let ownerId: string;

  beforeAll(async () => {
    ownerId = await createLocalAccount(db, "owner");
    owner = await login(k, "owner");
  });

  async function addClaude(defaults: { mode?: string } = {}) {
    const orgId = await createOrg(owner, "Manual");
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
    const { daemon } = await connectMachine(signedIn.credential, deviceId);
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
      models: expect.arrayContaining([expect.objectContaining({ id: "fake-fast" })]),
      efforts: ["low", "high"],
    });
    expect(daemon.ops.filter((o) => o.op === "detect")).toHaveLength(1);

    const message = { text: "hello there", clientMessageId: randomUUID() };
    const first = (text = message.text) =>
      owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/first-message`,
        payload: {
          target: { extension: "local-agents", targetKey: "claude" },
          deviceId,
          message: { ...message, text },
        },
      });
    return { orgId, deviceId, daemon, first };
  }

  async function expectMirrored(orgId: string, conversationId: string) {
    const reply = await waitForEvent(
      db,
      conversationId,
      (e) => e.type === "external_message",
      30_000,
      "mirrored assistant message",
    );
    expect((reply.payload as { text: string }).text).toBe("echo: hello there");
    // the last body mirrored is kept as (epoch, id) on the plugin's row
    await waitFor(async () => {
      const r = await sql<{ frame_epoch: string | null; last_frame_id: string | null }>`
        SELECT frame_epoch, last_frame_id FROM plugin_local_agents.conversations
        WHERE org_id = ${orgId} AND conversation_id = ${conversationId}`.execute(raw);
      const row = r.rows[0];
      return row?.frame_epoch != null && Number(row.last_frame_id) >= 3;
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
        admission: expect.objectContaining({
          conversationId,
          agent: "claude",
          initiator: "person",
          action: expect.objectContaining({ kind: "launch" }),
        }),
        cwd: null,
        text: "hello there",
      }),
    ]);
  });

  it("carries the current tree and turn from the kernel through the service socket for an owner denial", async () => {
    const { orgId, daemon, first } = await addClaude();
    const created = await first("ask permission");
    expect(created.statusCode, created.body).toBe(201);
    const conversationId = created.json().conversation.id as string;
    const request = await waitForEvent(
      db,
      conversationId,
      (e) => e.type === "external_request",
      30000,
      "permission request",
    );
    const { requestId, treeId, turnId } = request.payload as {
      requestId: string;
      treeId: string;
      turnId: string;
    };
    const launch = daemon.ops.find((o) => o.op === "start")?.admission as ServiceAdmission;
    expect(launch).toMatchObject({
      treeId,
      conversationId,
      action: { kind: "launch", messageId: turnId },
    });
    const response = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/conversations/${conversationId}/external-requests/${requestId}`,
      payload: { optionId: "deny" },
    });
    expect(response.statusCode, response.body).toBe(202);
    const reply = await waitForEvent(
      db,
      conversationId,
      (e) => e.type === "external_message",
      30000,
      "answered request",
    );
    expect(reply.payload).toMatchObject({ text: "answered: deny" });
    expect(daemon.ops.find((o) => o.op === "answer")).toMatchObject({
      conversationId,
      requestId,
      optionId: "deny",
      admission: {
        treeId,
        action: {
          kind: "answer",
          requestId,
          turnId,
          optionId: "deny",
          decision: "deny",
          route: "web",
        },
      },
    });
  });
});
