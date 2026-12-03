import type { StagedEffectOptions, TriggerEvent } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import type { DecisionHooks } from "../../src/domain/decision-state.js";
import { addMember, createProject } from "../../src/domain/projects.js";
import { type CollabDb, collabDb, type EffectContext } from "../../src/store/db.js";
import type { Project } from "../../src/store/types.js";
import { migrate, pluginDb } from "../helpers.js";

/** A migrated `plugin_collab` database for one test file. */
export async function domainDb(): Promise<{ db: CollabDb; close: () => Promise<void> }> {
  const pgc: TestContainer = await startTestPostgres();
  await migrate(pgc.url);
  const { db, destroy } = pluginDb(pgc.url);
  await sql`CREATE TABLE plugin_collab.test_events (
    id bigint GENERATED ALWAYS AS IDENTITY, event jsonb NOT NULL
  )`.execute(db);
  const ctx = {
    agents: { usableBy: async () => [] },
    log: { info() {}, warn() {}, error() {} },
    people: { get: async () => [] },
    triggers: { emit: recordEvent },
    inbox: { post: async () => ({ status: "staged" }) },
    outbox: { add: async () => ({ status: "staged" }) },
  } as unknown as EffectContext;
  return {
    db: collabDb(db, ctx),
    close: async () => {
      await destroy();
      await pgc.stop();
    },
  };
}

/** Decision hooks that owe nothing: for domain tests that do not look at inbox items. */
export const NO_DECISION_JOBS: DecisionHooks = {
  created: async () => {},
  readdressed: async () => {},
  closed: async () => {},
};

export const OWNER = { accountId: "acct-owner" };
export const ENGINEER = { accountId: "acct-eng" };
export const QA = { accountId: "acct-qa" };
export const GUEST = { accountId: "acct-guest" };
/** The owner's agent acting in one of the owner's conversations. */
export const OWNER_AGENT = {
  accountId: "acct-owner",
  agentId: "agent-pm",
  conversationId: "conv-1",
};

/** A project owned by OWNER with an engineer (engineering, agent-eng), a QA (qa, agent-qa) and a guest. */
export async function teamProject(db: CollabDb, orgId: string, key: string): Promise<Project> {
  const project = await createProject(db, orgId, OWNER, { key, name: `Project ${key}` });
  await addMember(db, orgId, OWNER, project.id, ENGINEER.accountId, {
    role: "member",
    functionLabel: "engineering",
    defaultAgentId: "agent-eng",
  });
  await addMember(db, orgId, OWNER, project.id, QA.accountId, {
    role: "member",
    functionLabel: "qa",
    defaultAgentId: "agent-qa",
  });
  await addMember(db, orgId, OWNER, project.id, GUEST.accountId, { role: "guest" });
  return project;
}

export async function recordEvent(event: TriggerEvent, options: StagedEffectOptions) {
  if (!options.tx || options.idempotencyKey !== event.dedupeKey) {
    throw new Error("Expected a keyed trigger effect in the mutation transaction");
  }
  await sql`INSERT INTO plugin_collab.test_events (event) VALUES (${JSON.stringify(event)}::jsonb)`.execute(
    options.tx as unknown as CollabDb,
  );
  return { status: "staged" as const, idempotencyKey: options.idempotencyKey };
}

export async function eventsOf(
  db: CollabDb,
  orgId: string,
  itemId: string,
): Promise<TriggerEvent[]> {
  const { rows } = await sql<{ event: TriggerEvent }>`
    SELECT event FROM plugin_collab.test_events
    WHERE event->>'orgId' = ${orgId} AND event->'subject'->>'id' = ${itemId}
    ORDER BY id
  `.execute(db);
  return rows.map((row) => row.event);
}
