import { fileURLToPath } from "node:url";
import {
  createDb,
  createDualReplicaHarness,
  createLocalAccount,
  type Harness,
  kernelDb,
  startTestPostgres,
  TEST_PASSWORD,
  waitFor,
} from "@capybara-hq/testing";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { applyDelayedInc } from "../src/index.js";

const PLUGIN = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const NAME = "example-counter";

let pgc: Awaited<ReturnType<typeof startTestPostgres>>;
const cleanups: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  pgc = await startTestPostgres();
});

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

afterAll(async () => {
  await pgc?.stop();
});

async function start(extensionConfig?: Record<string, unknown>): Promise<Harness> {
  const h = await createDualReplicaHarness({
    extensions: [PLUGIN],
    pgUrl: pgc.url,
    config: { auth: { cookieSecure: false } },
    ...(extensionConfig ? { extensionConfig } : {}),
  });
  cleanups.push(() => h.stop());
  return h;
}

/** An account that owns `orgs` new orgs with the counter on, and its personal API token. */
async function owner(h: Harness, login: string, orgs: number) {
  const raw = createDb(h.dbUrl, 2);
  cleanups.push(() => raw.destroy());
  await createLocalAccount(kernelDb(raw), login);
  const signedIn = await h.request("/api/v1/auth/login", {
    method: "POST",
    headers: { "x-capybara-csrf": "1", "content-type": "application/json" },
    body: JSON.stringify({ login, password: TEST_PASSWORD }),
  });
  expect(signedIn.status).toBe(200);
  await signedIn.body?.cancel();
  const cookie = signedIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const session = async (method: string, path: string, body: unknown) => {
    const res = await h.request(path, {
      method,
      headers: { "x-capybara-csrf": "1", cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as Record<string, unknown>;
    expect(res.status, JSON.stringify(json)).toBeLessThan(300);
    return json;
  };
  const orgIds: string[] = [];
  for (let i = 0; i < orgs; i++) {
    const { org } = (await session("POST", "/api/v1/orgs", { name: `${login} ${i}` })) as {
      org: { id: string };
    };
    await session("PUT", `/api/v1/orgs/${org.id}/extensions/${NAME}`, { enabled: true });
    orgIds.push(org.id);
  }
  const { token } = (await session("POST", "/api/v1/me/tokens", { name: "counter" })) as {
    token: string;
  };
  return { orgIds, token };
}

/** A member route of the counter in `orgId`, with the personal token (none: signed out). */
function call(h: Harness, orgId: string, method: "GET" | "POST", path: string, token?: string) {
  return h.request(`/plugins/${NAME}/orgs/${orgId}${path}`, {
    method,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

async function count(h: Harness, orgId: string, token: string): Promise<number> {
  const r = await call(h, orgId, "GET", "/count", token);
  expect(r.status).toBe(200);
  return ((await r.json()) as { count: number }).count;
}

async function inc(h: Harness, orgId: string, token: string): Promise<number> {
  const r = await call(h, orgId, "POST", "/inc", token);
  expect(r.status).toBe(200);
  return ((await r.json()) as { count: number }).count;
}

// biome-ignore lint/suspicious/noExplicitAny: the plugin's tables come from its migrations, untyped here
type AnyDb = Kysely<any>;

function plugin(h: Harness): AnyDb {
  const db = new Kysely<Record<string, never>>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: h.dbUrl, max: 2 }) }),
  });
  cleanups.push(() => db.destroy());
  return db.withSchema("plugin_example_counter") as AnyDb;
}

async function eventRows(h: Harness, orgId: string): Promise<number> {
  const r = await plugin(h)
    .selectFrom("events")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("org_id", "=", orgId)
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

// Every case starts two replica child processes: 5 s is not enough when the whole suite runs in parallel
describe("example-counter (dual replica)", { timeout: 60_000 }, () => {
  it("5 alternating increments: the count is 5 and the org has 5 events", async () => {
    const h = await start();
    const { orgIds, token } = await owner(h, "alice", 1);
    const [org] = orgIds as [string];
    for (let i = 1; i <= 5; i++) expect(await inc(h, org, token)).toBe(i);
    expect(await count(h, org, token)).toBe(5);
    expect(await eventRows(h, org)).toBe(5);
  });

  it("two orgs keep separate counts", async () => {
    const h = await start();
    const { orgIds, token } = await owner(h, "alice", 2);
    const [a, b] = orgIds as [string, string];
    for (let i = 0; i < 3; i++) await inc(h, a, token);
    await inc(h, b, token);
    expect(await count(h, a, token)).toBe(3);
    expect(await count(h, b, token)).toBe(1);
    expect(await eventRows(h, a)).toBe(3);
    expect(await eventRows(h, b)).toBe(1);
  });

  it("refuses a signed-out caller and a non-member", async () => {
    const h = await start();
    const alice = await owner(h, "alice", 1);
    const bob = await owner(h, "bob", 1);
    const [org] = alice.orgIds as [string];
    for (const [method, path] of [
      ["GET", "/count"],
      ["POST", "/inc"],
      ["POST", "/inc-later"],
    ] as const) {
      const signedOut = await call(h, org, method, path);
      expect(signedOut.status, `${method} ${path}`).toBe(401);
      await signedOut.body?.cancel();
      const outsider = await call(h, org, method, path, bob.token);
      expect(outsider.status, `${method} ${path}`).toBe(404);
      await outsider.body?.cancel();
    }
    expect(await count(h, org, alice.token)).toBe(0);
  });

  it("deployment config step: 2, 3 increments: the count is 6", async () => {
    const h = await start({ [NAME]: { step: 2 } });
    const { orgIds, token } = await owner(h, "alice", 1);
    const [org] = orgIds as [string];
    for (let i = 0; i < 3; i++) await inc(h, org, token);
    expect(await count(h, org, token)).toBe(6);
  });

  it("inc-later: the org's count grows by one (the job may run on either replica)", async () => {
    const h = await start();
    const { orgIds, token } = await owner(h, "alice", 2);
    const [a, b] = orgIds as [string, string];
    const r = await call(h, a, "POST", "/inc-later", token);
    expect(r.status).toBe(200);
    await r.body?.cancel();
    await waitFor(async () => (await count(h, a, token)) === 1, 10_000, "the delayed increment");
    expect(await count(h, b, token)).toBe(0);
  });

  it("the delayed job is idempotent by jobId: the same jobId twice counts once", async () => {
    const h = await start();
    const { orgIds, token } = await owner(h, "alice", 1);
    const [org] = orgIds as [string];
    const db = plugin(h);
    expect(await applyDelayedInc(db, org, "job-1", 1)).toBe(true);
    expect(await applyDelayedInc(db, org, "job-1", 1)).toBe(false);
    expect(await applyDelayedInc(db, org, "job-2", 1)).toBe(true);
    expect(await count(h, org, token)).toBe(2);
    expect(await eventRows(h, org)).toBe(2);
  });
});
