import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  deviceServiceFilesDigest,
  localAgentModeDigest,
  parseMachineConsent,
  parseServiceAdmission,
  parseServicePlacement,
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
import { pgStore } from "../src/store.js";
import { rawRequest, removeDir, startTestDaemon, type TestDaemon } from "./daemon/helpers.js";
import { fakeDeviceHello } from "./fixtures/fake-dial-in/hello.js";
import { detection } from "./fixtures/mem.js";

/**
 * local-agents in one in-process kernel (api, worker and gateway roles), with a test device
 * provider over the dial-in channel. The fake supervisor starts the real daemon with a scripted
 * CLI registry. The kernel supplies placement on ensure and admissions on service requests.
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
const services = new Set<TestDaemon>();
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
  beforeLaunch?: (socket: string, payload: string, admission: ServiceAdmission) => Promise<void>;
  ops: Record<string, unknown>[];
}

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
  let service: TestDaemon | undefined;
  let installed: string | undefined;
  const { id: machineId, consent } = await db
    .selectFrom("device_machines")
    .select(["id", "consent"])
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .executeTakeFirstOrThrow();
  const host = fakeHostServiceHandler(deviceId, "local-agents", undefined, machineId);
  machine.onRequest(async (body) => {
    const b = body as Record<string, unknown>;
    if (b.op === "service.ensure" && b.host === true && !b.ifRunning) {
      const placement = parseServicePlacement(b.placement, { host: true });
      if (!placement) throw Error("Missing supervisor placement.");
      const response = await host(body);
      if (!service && (response as { ok?: boolean }).ok) {
        installed = placement.placementId;
        service = await startTestDaemon({
          placementId: installed,
          registry: new FakeRegistry(),
          onEvent: (body) =>
            machine.send({
              op: "service.event",
              name: SERVICE_ID,
              seq: ++seq,
              body: b64json(body),
            }),
        });
        services.add(service);
        service.daemon.detectInBackground();
      }
      if (service && placement.placementId !== installed)
        throw Error("Unexpected replacement in kernel fixture.");
      return response;
    }
    if (b.op === "service.stopHost") {
      const response = await host(body);
      if (service && (response as { ok?: boolean }).ok && b.placementId === installed) {
        await service.stop();
        services.delete(service);
        removeDir(service.stateDir);
        service = undefined;
      }
      return response;
    }
    if (!service) return host(body);
    if (b.op === "stopTree") {
      const control = { kind: b.op, ...parseTreeStop(b.args) };
      return rawRequest(service.socketPath, undefined, control);
    }
    if (b.op !== "service.request" || b.name !== SERVICE_ID) return host(body);
    const checked = await host(body);
    if (!(checked as { ok?: boolean }).ok) return checked;
    const payload = Buffer.from(String(b.body), "base64").toString("utf8");
    const req = JSON.parse(payload);
    const admission = b.admission === undefined ? undefined : parseServiceAdmission(b.admission);
    if (req.op === "start" && admission)
      await daemon.beforeLaunch?.(service.socketPath, payload, admission);
    daemon.ops.push({ ...req, admission });
    const reply = await rawRequest(service.socketPath, payload, admission);
    return { ok: true, result: { body: b64json(reply) } };
  });
  return { daemon, machineId, epoch: parseMachineConsent(consent).epoch };
}

describe("local-agents in a kernel", () => {
  let owner: KernelRequest;
  let ownerId: string;

  beforeAll(async () => {
    ownerId = await createLocalAccount(db, "owner");
    owner = await login(k, "owner");
  });

  it("allows all three new agent kinds but rejects unknown kinds in storage", async () => {
    const id = await createOrg(owner, `Kinds-${randomUUID().slice(0, 8)}`);
    await enable(owner, id, "local-agents");
    const write = (kind: string) =>
      sql`INSERT INTO plugin_local_agents.added_agents(org_id,account_id,device_id,kind) VALUES (${id},${id},${id},${kind})`.execute(
        raw,
      );
    for (const kind of ["copilot", "qwen", "kimi"]) await write(kind);
    const rows = await sql<{
      show_in_picker: boolean;
    }>`SELECT show_in_picker FROM plugin_local_agents.added_agents WHERE org_id=${id}`.execute(raw);
    expect(rows.rows.map((r) => r.show_in_picker)).toEqual([true, true, true]);
    const store = pgStore(() => raw.withSchema("plugin_local_agents"));
    const person = { orgId: id, accountId: id };
    const other = { ...person, accountId: randomUUID() };
    await Promise.all([
      store.setShowInPicker(other, id, "kimi", false),
      store.setDefaults(other, id, "kimi", { model: "chosen" }),
    ]);
    expect(await store.addedAgent(other, id, "kimi")).toMatchObject({
      showInPicker: false,
      defaults: { model: "chosen" },
    });
    expect((await store.addedAgent(person, id, "kimi"))?.showInPicker).toBe(true);
    await store.setDefaults(other, id, "kimi", {});
    expect(await store.addedAgent(other, id, "kimi")).toMatchObject({
      showInPicker: false,
      defaults: {},
    });
    await store.setShowInPicker(person, id, "kimi", false);
    expect(
      (await store.addedAgents(person)).filter((a) => !a.showInPicker).map((a) => a.kind),
    ).toEqual(["kimi"]);
    expect((await store.addedAgent(person, id, "kimi"))?.showInPicker).toBe(false);
    await expect(write("unknown")).rejects.toMatchObject({
      code: "23514",
      constraint: "added_agents_kind_check",
    });
  });

  it("fences stale stop and quota errors with the observed cache revision", async () => {
    const orgId = await createOrg(owner, `Refresh-${randomUUID().slice(0, 8)}`);
    await enable(owner, orgId, "local-agents");
    const person = { orgId, accountId: ownerId };
    const store = pgStore(() => raw.withSchema("plugin_local_agents"));
    const id = randomUUID();
    const stoppedStartAt = new Date().toISOString();
    expect(await store.markStopped(person, id, undefined, stoppedStartAt)).toBe(true);
    const [stopped] = await store.deviceStates(person, [id]);
    expect(stopped?.blocked).toMatchObject({ code: "not_running", stoppedStartAt });
    await store.saveBlocked(person, id, null);
    expect(await store.markStopped(person, id, stopped?.revision, stoppedStartAt)).toBe(false);
    const [running] = await store.deviceStates(person, [id]);
    expect(running?.blocked).toBeNull();
    expect(await store.markStopped(person, id, running?.revision, stoppedStartAt)).toBe(true);
    const now = Date.now();
    const report = (age: number) =>
      detection("codex", { checkedAt: new Date(now - age).toISOString(), loggedIn: age !== 0 });
    expect(await store.saveDetect(person, id, [report(61000)], 60000)).toBe(false);
    expect(await store.saveDetect(person, id, [report(0)], 60000)).toBe(true);
    const [negative] = await store.deviceStates(person, [id]);
    expect(await store.markStopped(person, id, negative?.revision, stoppedStartAt)).toBe(true);
    expect(await store.saveDetect(person, id, [report(1000)], 60000)).toBe(false);
    expect((await store.deviceStates(person, [id]))[0]?.detect?.[0]?.loggedIn).toBe(false);
    const stamp = (ms: number) => ({
      inventoryAt: new Date(now).toISOString(),
      startedAt: new Date(now + ms).toISOString(),
    });
    await store.saveUsage(person, id, "codex", { windows: [] }, null, stamp(1));
    const [prior] = await store.usage(person, [id]);
    if (!prior) throw Error("No prior quota");
    await store.saveUsage(person, id, "codex", { windows: [], plan: "new" }, null, stamp(3));
    await store.saveUsage(person, id, "codex", { windows: [] }, null, stamp(2));
    await store.invalidateUsage(person, prior);
    const [current] = await store.usage(person, [id]);
    if (!current) throw Error("Missing newer quota");
    expect(current.report).toMatchObject({ plan: "new" });
    await store.invalidateUsage(person, current);
    await store.saveUsage(person, id, "codex", { windows: [] }, null, stamp(2));
    expect(await store.usage(person, [id])).toEqual([]);
    await store.saveUsage(person, id, "codex", { windows: [] }, null, stamp(4));
    expect(await store.saveDetect(person, id, [report(-5)], 60000)).toBe(true);
    await store.saveUsage(person, id, "codex", { windows: [] }, null, stamp(6));
    expect(await store.usage(person, [id])).toEqual([]);
  });

  async function discoverClaude() {
    const orgId = await createOrg(owner, `Discovery-${randomUUID().slice(0, 8)}`);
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
    const { daemon, machineId, epoch } = await connectMachine(signedIn.credential, deviceId);
    // Match core's host fixture. The machine ceiling and both owner decisions are independent.
    const spec = await serviceSpecLoader()();
    for (const kind of ["hostServices", "service"] as const)
      await db
        .insertInto("device_owner_consents")
        .values({
          org_id: orgId,
          device_id: deviceId,
          account_id: ownerId,
          id: randomUUID(),
          machine_id: machineId,
          epoch,
          kind,
          decision: JSON.stringify({ accountId: ownerId }),
          ...(kind === "service" && {
            service: SERVICE_ID,
            files_digest: deviceServiceFilesDigest(spec.files),
          }),
        })
        .execute();
    const action = async (actionId: string, fields: Record<string, string | boolean> = {}) => {
      const response = await owner({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/ui/actions/local-agents/agents`,
        payload: { actionId, payload: { deviceId, ...fields }, locale: "en" },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).not.toMatchObject({ tone: "error" });
    };
    await action("setup");
    const store = pgStore(() => raw.withSchema("plugin_local_agents"));
    const person = { orgId, accountId: ownerId };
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
    expect(targets.map((t) => t.target.key)).toEqual(["claude", "codex", "agy"]);
    expect(targets[0]?.target.devices.map((d) => d.deviceId)).toEqual([deviceId]);
    expect(await store.addedAgents(person)).toEqual([]);
    expect((await store.claimTimes(person, [deviceId], "starting")).size).toBe(0);
    // Startup supplies the inventory, including for subsequent reads.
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
      defaults: { mode: "manual" },
    });
    expect(daemon.ops.filter((o) => o.op === "detect")).toHaveLength(0);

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
    return { orgId, deviceId, daemon, first, action, store, person };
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

  it("the first message to Claude Code without preferences reaches the daemon and its reply is mirrored", async () => {
    const { orgId, daemon, first, action, store, person } = await discoverClaude();
    const created = await first();
    expect(created.statusCode, created.body).toBe(201);
    const conversationId = (created.json() as { conversation: { id: string } }).conversation.id;
    await expectMirrored(orgId, conversationId);
    expect(await store.addedAgents(person)).toEqual([]);
    await action("setShowInPicker", { kind: "claude", showInPicker: false });
    expect(await store.conversation(orgId, conversationId)).toMatchObject({
      kind: "claude",
      started: true,
    });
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

  it("applies selected defaults from the first explicit settings edit", async () => {
    const { daemon, first, action } = await discoverClaude();
    await action("setDefaults", {
      kind: "claude",
      model: "fake-deep",
      effort: "high",
      mode: "manual",
    });
    const result = await first();
    expect(result.statusCode, result.body).toBe(201);
    await waitFor(() => Promise.resolve(daemon.ops.some((o) => o.op === "start")));
    expect(daemon.ops.find((o) => o.op === "start")).toMatchObject({
      kind: "claude",
      model: "fake-deep",
      effort: "high",
      mode: "manual",
    });
  });

  it("checks the kernel launch digest on the daemon socket before accepting the original admission", async () => {
    const { orgId, daemon, first } = await discoverClaude();
    const probes: unknown[] = [];
    daemon.beforeLaunch = async (socket, payload, admission) => {
      const { modeDigest, ...missing } = admission;
      probes.push(modeDigest);
      probes.push(await rawRequest(socket, payload, missing));
      probes.push(
        await rawRequest(socket, payload, {
          ...admission,
          modeDigest: localAgentModeDigest("claude", "plan"),
        }),
      );
    };
    const created = await first();
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json().conversation;
    await expectMirrored(orgId, id);
    expect(probes).toEqual([
      localAgentModeDigest("claude", "manual"),
      expect.objectContaining({ ok: false, error: "Invalid service envelope." }),
      expect.objectContaining({ ok: false, error: "The agent mode mapping has changed." }),
    ]);
    expect(daemon.ops.filter((o) => o.op === "start")).toMatchObject([
      { admission: { conversationId: id, agent: "claude", mode: "manual", modeDigest: probes[0] } },
    ]);
  });

  it("carries the current tree and turn from the kernel through the service socket for an owner denial", async () => {
    const { orgId, daemon, first } = await discoverClaude();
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
