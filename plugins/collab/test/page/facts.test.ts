import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createItem, transition } from "../../src/domain/items.js";
import "../../src/page/actions.js";
import type {
  ItemDetailResult,
  ProjectBoardResult,
  ProjectItemsResult,
  ProjectsListResult,
} from "../../src/page/contract.js";
import type { CollabDb } from "../../src/store/db.js";
import type { Item } from "../../src/store/types.js";
import { domainDb, ENGINEER, NO_DECISION_JOBS, OWNER, QA, teamProject } from "../domain/setup.js";
import { pageCtx } from "./fake.js";

let db: CollabDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await domainDb());
});
afterAll(async () => {
  await close();
});

const AGENTS = {
  [OWNER.accountId]: [{ id: "agent-pm", name: "PM agent" }],
  [ENGINEER.accountId]: [{ id: "agent-eng", name: "Engineer agent" }],
  [QA.accountId]: [{ id: "agent-qa", name: "QA agent" }],
};

async function setItem(id: string, patch: Partial<Record<keyof Item, unknown>>) {
  await db
    .updateTable("items")
    .set(patch as never)
    .where("id", "=", id)
    .execute();
}

/**
 * A team project with: a requirement in review that the engineer's agent works on and whose gate
 * into "ready" waits on the owner, a done task, a canceled task and an open bug.
 */
async function seeded(org: string, key: string) {
  const project = await teamProject(db, org, key);
  let req = await createItem(db, org, OWNER, {
    projectId: project.id,
    type: "requirement",
    title: "Export reports as PDF",
  });
  for (const to of ["drafting", "review"]) {
    const out = await transition(db, org, ENGINEER, req.id, req.version, to, {
      decisions: NO_DECISION_JOBS,
    });
    if (!("item" in out)) throw new Error("unexpected gate");
    req = out.item;
  }
  await setItem(req.id, {
    responsible_account_id: ENGINEER.accountId,
    executing_agent_id: "agent-eng",
    agent_state: "working",
    agent_conversation_id: "conv-work",
  });
  const done = await createItem(db, org, OWNER, {
    projectId: project.id,
    type: "task",
    title: "Done task",
    parentId: req.id,
  });
  await setItem(done.id, { status_key: "done", closed_at: new Date() });
  const canceled = await createItem(db, org, OWNER, {
    projectId: project.id,
    type: "task",
    title: "Canceled task",
    parentId: req.id,
  });
  await setItem(canceled.id, { status_key: "canceled", closed_at: new Date() });
  const open = await createItem(db, org, OWNER, {
    projectId: project.id,
    type: "task",
    title: "Open task",
    parentId: req.id,
  });
  const bug = await createItem(db, org, OWNER, {
    projectId: project.id,
    type: "bug",
    title: "Crash on save",
  });
  const fake = pageCtx(db, AGENTS);
  const fresh = await db
    .selectFrom("items")
    .select("version")
    .where("id", "=", req.id)
    .executeTakeFirstOrThrow();
  // The engineer asks the owner to confirm the move into "ready".
  const asked = await fake.act(org, ENGINEER.accountId, "item.move", {
    itemId: req.id,
    version: fresh.version,
    to: "ready",
  });
  expect(asked.toast?.zh).toContain("确认");
  return { project, fake, req, done, canceled, open, bug };
}

describe("page data of the redesigned screens", () => {
  it("projects.list aggregates progress, open counts, what waits on me and the member stack", async () => {
    const org = "org-facts-list";
    const { fake } = await seeded(org, "FAC");
    const archived = await teamProject(db, org, "OLD");
    await db
      .updateTable("projects")
      .set({ archived: true })
      .where("id", "=", archived.id)
      .execute();

    fake.agentReads.length = 0;
    const list = await fake.query<ProjectsListResult>(org, OWNER.accountId, "projects.list");
    expect(list.projects.map((p) => [p.key, p.archived])).toEqual([
      ["FAC", false],
      ["OLD", true],
    ]);
    const fac = list.projects[0];
    expect(fac).toMatchObject({
      role: "owner",
      // Five items, one canceled: four count, one of them done.
      progress: { done: 1, total: 4 },
      openItems: 3,
      awaitingMe: 1,
      memberCount: { people: 4, agents: 2 },
    });
    expect(fac?.openByType.map((t) => [t.type, t.count])).toEqual([
      ["requirement", 1],
      ["task", 1],
      ["bug", 1],
    ]);
    expect(fac?.openByType[0]?.name).toEqual({ zh: "需求", en: "Requirement" });
    // People first (the owner leading), then agents: the executing one, then default agents.
    expect(fac?.members.map((m) => [m.kind, m.name])).toEqual([
      ["person", "Wang"],
      ["person", "Zhang"],
      ["person", "Chen"],
      ["person", "Guest"],
      ["agent", "Engineer agent"],
      ["agent", "QA agent"],
    ]);
    // The newest history entry (the gate request) is the project's latest activity.
    const newest = await db
      .selectFrom("activity")
      .select((eb) => eb.fn.max("created_at").as("at"))
      .where("org_id", "=", org)
      .executeTakeFirstOrThrow();
    expect(fac?.updatedAt).toBe(new Date(newest.at as Date).toISOString());
    // An empty project: nothing to do, its creation is its latest activity.
    expect(list.projects[1]).toMatchObject({
      progress: { done: 0, total: 0 },
      openItems: 0,
      awaitingMe: 0,
    });
    expect(list.projects[1]?.updatedAt).toBe(archived.created_at.toISOString());
    // Each person's usable agents are read once for the whole list.
    expect(new Set(fake.agentReads).size).toBe(fake.agentReads.length);

    const eng = await fake.query<ProjectsListResult>(org, ENGINEER.accountId, "projects.list");
    expect(eng.projects.find((p) => p.key === "FAC")).toMatchObject({
      role: "member",
      awaitingMe: 0,
    });
  });

  it("the member stack is capped while the counts stay whole", async () => {
    const org = "org-facts-faces";
    const project = await teamProject(db, org, "BIG");
    await db
      .insertInto("project_members")
      .values(
        Array.from({ length: 6 }, (_, i) => ({
          org_id: org,
          project_id: project.id,
          account_id: `acct-extra-${i}`,
          role: "member" as const,
          function_label: null,
          default_agent_id: `agent-extra-${i}`,
        })),
      )
      .execute();
    const fake = pageCtx(db, AGENTS);
    const list = await fake.query<ProjectsListResult>(org, OWNER.accountId, "projects.list");
    const row = list.projects[0];
    expect(row?.memberCount).toEqual({ people: 10, agents: 8 });
    expect(row?.members.filter((m) => m.kind === "person")).toHaveLength(5);
    expect(row?.members.filter((m) => m.kind === "agent")).toHaveLength(5);
    // An agent the kernel cannot name falls back to its id.
    expect(row?.members.find((m) => m.id === "agent-extra-0")).toMatchObject({
      name: "agent-extra-0",
    });
  });

  it("board cards and table rows say running and awaiting me; the scope counts every type", async () => {
    const org = "org-facts-board";
    const { fake } = await seeded(org, "BRD");
    const board = await fake.query<ProjectBoardResult>(org, OWNER.accountId, "project.board", {
      project: "BRD",
      type: "requirement",
    });
    expect(board.type).toBe("requirement");
    expect(board.typeCounts).toEqual({ requirement: 1, task: 3, bug: 1 });
    expect(board.cards[0]).toMatchObject({
      key: "BRD-1",
      type: "requirement",
      running: true,
      awaitingMe: true,
      pendingGate: "ready",
      agent: { id: "agent-eng", name: "Engineer agent" },
    });
    const allBoard = await fake.query<ProjectBoardResult>(org, OWNER.accountId, "project.board", {
      project: "BRD",
    });
    expect(allBoard.type).toBeNull();
    expect(allBoard.cards).toHaveLength(5);
    expect(allBoard.typeCounts).toEqual({ requirement: 1, task: 3, bug: 1 });
    const asEngineer = await fake.query<ProjectBoardResult>(
      org,
      ENGINEER.accountId,
      "project.board",
      { project: "BRD", type: "task", filter: { q: "task" } },
    );
    expect(asEngineer.typeCounts).toEqual({ requirement: 0, task: 3, bug: 0 });
    expect(asEngineer.cards.every((c) => c.type === "task" && !c.running && !c.awaitingMe)).toBe(
      true,
    );
    const engReq = await fake.query<ProjectBoardResult>(org, ENGINEER.accountId, "project.board", {
      project: "BRD",
      type: "requirement",
    });
    expect(engReq.cards[0]).toMatchObject({ running: true, awaitingMe: false });

    const table = await fake.query<ProjectItemsResult>(org, OWNER.accountId, "project.items", {
      project: "BRD",
      sort: { field: "key", dir: "asc" },
    });
    expect(table.rows.map((r) => [r.key, r.running, r.awaitingMe])).toEqual([
      ["BRD-1", true, true],
      ["BRD-2", false, false],
      ["BRD-3", false, false],
      ["BRD-4", false, false],
      ["BRD-5", false, false],
    ]);
  });

  it("an agent that is waiting or idle, or no longer executing, is not running", async () => {
    const org = "org-facts-idle";
    const { fake, req } = await seeded(org, "IDL");
    const card = async () =>
      (
        await fake.query<ProjectBoardResult>(org, OWNER.accountId, "project.board", {
          project: "IDL",
          type: "requirement",
        })
      ).cards[0];
    await setItem(req.id, { agent_state: "waiting" });
    expect((await card())?.running).toBe(false);
    await setItem(req.id, { agent_state: "working", executing_agent_id: null });
    expect(await card()).toMatchObject({ running: false, agent: null });
  });

  it("item.detail has the tab counts, child progress and the run state", async () => {
    const org = "org-facts-detail";
    const { fake, req } = await seeded(org, "DTL");
    await fake.act(org, QA.accountId, "item.comment", { itemId: req.id, body: "Looks good" });
    await db
      .insertInto("artifacts")
      .values({
        org_id: org,
        item_id: req.id,
        kind: "doc",
        name: "Spec",
        url: "https://example.com/spec",
        author: JSON.stringify(OWNER),
      })
      .execute();
    fake.conversations.set(req.id, [
      {
        id: "conv-work",
        title: null,
        ownerAccountId: ENGINEER.accountId,
        agentId: "agent-eng",
        state: "running",
        lastActivityAt: new Date().toISOString(),
      },
    ]);
    const activity = await db
      .selectFrom("activity")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("item_id", "=", req.id)
      .executeTakeFirstOrThrow();
    const detail = await fake.query<ItemDetailResult>(org, OWNER.accountId, "item.detail", {
      key: "DTL-1",
    });
    expect(detail.counts).toEqual({
      activity: Number(activity.n),
      artifacts: 1,
      decisions: 1,
      conversations: 1,
    });
    // Three children, one canceled: one of two done.
    expect(detail.childProgress).toEqual({ done: 1, total: 2 });
    expect(detail.children.map((c) => c.key)).toEqual(["DTL-2", "DTL-3", "DTL-4"]);
    expect(detail.item).toMatchObject({
      running: true,
      agentState: "working",
      agentConversationId: "conv-work",
    });

    const child = await fake.query<ItemDetailResult>(org, OWNER.accountId, "item.detail", {
      key: "DTL-2",
    });
    expect(child.parent).toMatchObject({ key: "DTL-1", title: "Export reports as PDF" });
    expect(child.childProgress).toEqual({ done: 0, total: 0 });
    expect(child.counts.conversations).toBe(0);
    expect(child.item.running).toBe(false);

    // The kernel failing to list conversations leaves the page up without that count.
    const conversations = fake.ctx.conversations as { bySubject: unknown };
    const saved = conversations.bySubject;
    conversations.bySubject = async () => {
      throw new Error("kernel unavailable");
    };
    try {
      const degraded = await fake.query<ItemDetailResult>(org, OWNER.accountId, "item.detail", {
        key: "DTL-1",
      });
      expect(degraded.counts.conversations).toBeNull();
    } finally {
      conversations.bySubject = saved;
    }
  });
});
