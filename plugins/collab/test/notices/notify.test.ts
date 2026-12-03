import type { UiOrgActionArgs } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assign } from "../../src/domain/assignment.js";
import { answerDecision, askDecision } from "../../src/domain/decisions.js";
import { comment, createItem, transition } from "../../src/domain/items.js";
import { addMember, removeMember } from "../../src/domain/projects.js";
import { setItemWatching } from "../../src/domain/watchers.js";
import { drainOrg } from "../../src/events/emitter.js";
import { notifying } from "../../src/notify.js";
import type { CollabDb } from "../../src/store/db.js";
import { dispatchAction } from "../../src/ui/actions.js";
import {
  domainDb,
  ENGINEER,
  NO_DECISION_JOBS,
  OWNER,
  OWNER_AGENT,
  QA,
  teamProject,
} from "../domain/setup.js";
import { noticeCtx } from "./fake.js";

let db: CollabDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await domainDb());
});
afterAll(async () => {
  await close();
});

const AGENTS = {
  [ENGINEER.accountId]: [{ id: "agent-eng", name: "Engineer agent" }],
  [QA.accountId]: [{ id: "agent-qa", name: "QA agent" }],
};

async function task(orgId: string, key: string) {
  const project = await teamProject(db, orgId, key);
  const item = await createItem(db, orgId, OWNER, {
    projectId: project.id,
    type: "task",
    title: "Fix login",
  });
  return { project, item };
}

async function activityOf(itemId: string) {
  return db
    .selectFrom("activity")
    .selectAll()
    .where("item_id", "=", itemId)
    .orderBy("created_at")
    .execute();
}

it("posts bilingual watcher notices for comments, status and an answer without a directed event", async () => {
  const org = "watch-notices";
  const { item } = await task(org, "WN");
  const fake = noticeCtx(db, AGENTS);
  await setItemWatching(db, org, ENGINEER, item.id, true);
  await setItemWatching(db, org, OWNER, item.id, true);
  await notifying(fake.ctx, org, () => comment(db, org, OWNER, item.id, "New comment"));
  await notifying(fake.ctx, org, () =>
    transition(db, org, OWNER, item.id, item.version, "in_progress"),
  );
  const decision = await askDecision(
    db,
    org,
    OWNER_AGENT,
    {
      itemId: item.id,
      question: "Which option?",
      options: [],
      blocking: false,
    },
    { decisions: NO_DECISION_JOBS },
  );
  await notifying(fake.ctx, org, () =>
    answerDecision(
      db,
      org,
      OWNER.accountId,
      decision.id,
      { text: "private answer" },
      { decisions: NO_DECISION_JOBS },
    ),
  );

  const posts = fake.posts.filter((post) => post.kind === "collab.watched");
  expect(posts).toHaveLength(3);
  expect(posts.map((post) => post.body)).toEqual([
    { zh: "事项有新评论。", en: "The item has a new comment." },
    { zh: "事项状态已变更。", en: "The item status changed." },
    { zh: "事项上的决策已答复。", en: "A decision on the item was answered." },
  ]);
  expect(fake.effectKeys).toEqual(posts.map((post) => `${ENGINEER.accountId}:${post.dedupeKey}`));
  for (const post of posts) {
    expect(post).toMatchObject({
      accountId: ENGINEER.accountId,
      link: "/p/collab/projects?item=WN-1",
    });
    expect(JSON.stringify(post)).not.toContain("private answer");
  }
});

it("checks subscriptions at delivery and dedupes a notice after a partial failure", async () => {
  const org = "watch-retry";
  const { project, item } = await task(org, "WR");
  const fake = noticeCtx(db, AGENTS);
  await setItemWatching(db, org, ENGINEER, item.id, true);
  await setItemWatching(db, org, QA, item.id, true);
  fake.controls.beforePost = async (input) => {
    if (input.accountId === ENGINEER.accountId) throw new Error("temporary inbox failure");
  };
  await notifying(fake.ctx, org, () => comment(db, org, OWNER, item.id, "New comment"));
  expect(fake.posts).toHaveLength(1);
  await removeMember(db, org, OWNER, project.id, ENGINEER.accountId);
  const retried: string[] = [];
  fake.controls.beforePost = async (input) => {
    retried.push(input.accountId);
  };
  await db
    .updateTable("activity")
    .set({ created_at: sql`now() - interval '2 minutes'` })
    .where("org_id", "=", org)
    .where("kind", "=", "commented")
    .execute();
  await drainOrg(fake.ctx, { orgId: org, step: 0 });
  expect(retried).toEqual([]);
  expect(fake.posts.map((notice) => notice.accountId)).toEqual([QA.accountId]);
  expect(fake.effectKeys).toEqual([`${QA.accountId}:${fake.posts[0]?.dedupeKey}`]);
  expect(
    (await activityOf(item.id)).find((a) => a.kind === "commented")?.notified_at,
  ).toBeInstanceOf(Date);
});

it("rechecks a later recipient after an earlier inbox post changes their subscription", async () => {
  const org = "watch-unfollow-during-post";
  const { item } = await task(org, "WUD");
  const fake = noticeCtx(db, AGENTS);
  await setItemWatching(db, org, ENGINEER, item.id, true);
  await setItemWatching(db, org, QA, item.id, true);
  fake.controls.beforePost = async (input) => {
    if (input.accountId === ENGINEER.accountId) await setItemWatching(db, org, QA, item.id, false);
  };
  await notifying(fake.ctx, org, () => comment(db, org, OWNER, item.id, "New comment"));
  expect(fake.posts.map((notice) => notice.accountId)).toEqual([ENGINEER.accountId]);
});

it("schedules another org drain when a watcher notice pass fills its batch", async () => {
  const org = "watch-notice-batch";
  const { item } = await task(org, "WB");
  const fake = noticeCtx(db, AGENTS);
  let queued = 0;
  fake.ctx.queue.add = async () => {
    queued++;
  };
  await setItemWatching(db, org, ENGINEER, item.id, true);
  await db
    .insertInto("activity")
    .values(
      Array.from({ length: 201 }, () => ({
        org_id: org,
        item_id: item.id,
        actor: JSON.stringify(OWNER),
        kind: "commented",
        watcher_recipients: [ENGINEER.accountId],
        created_at: sql<Date>`now() - interval '2 minutes'`,
      })),
    )
    .execute();
  await drainOrg(fake.ctx, { orgId: org, step: 0 });
  expect(fake.posts).toHaveLength(200);
  expect(queued).toBe(1);
  await drainOrg(fake.ctx, { orgId: org, step: 0 });
  expect(fake.posts).toHaveLength(201);
  expect(queued).toBe(1);
});

describe("assignment notices", () => {
  it("assignment by someone else posts one inbox item with a stop action", async () => {
    const org = "org-notice-1";
    const { item } = await task(org, "NOA");
    const fake = noticeCtx(db, AGENTS);
    await notifying(fake.ctx, org, () =>
      assign(db, org, OWNER_AGENT, item.id, item.version, {
        responsibleAccountId: ENGINEER.accountId,
        executingAgentId: "agent-eng",
      }),
    );
    expect(fake.posts).toHaveLength(1);
    const post = fake.posts[0];
    expect(post).toMatchObject({
      orgId: org,
      accountId: ENGINEER.accountId,
      kind: "collab.assigned",
      title: { zh: "NOA-1 已指派给你：Fix login", en: "NOA-1 assigned to you: Fix login" },
      body: { zh: "Engineer agent正在处理。", en: "Engineer agent is working on it." },
      link: "/p/collab/projects?item=NOA-1",
    });
    expect(post?.actions).toEqual([
      {
        id: "stop",
        label: { zh: "停止智能体", en: "Stop agent" },
        style: "danger",
        uiAction: {
          contribution: "projects",
          actionId: "inbox.stop-agent",
          payload: { itemId: item.id, agentId: "agent-eng" },
        },
      },
    ]);
    expect(post?.dedupeKey).toMatch(new RegExp(`^collab\\.assigned-${item.id}-`));
    expect(fake.effectKeys).toEqual([`${ENGINEER.accountId}:${post?.dedupeKey}`]);
  });

  it("self-assignment and taking the agent off post nothing", async () => {
    const org = "org-notice-2";
    const { item } = await task(org, "NOB");
    const fake = noticeCtx(db, AGENTS);
    // The engineer takes the item for themselves.
    const mine = await notifying(fake.ctx, org, () =>
      assign(db, org, ENGINEER, item.id, item.version, {
        responsibleAccountId: ENGINEER.accountId,
        executingAgentId: "agent-eng",
      }),
    );
    // The owner takes the agent off: the engineer keeps it, nobody is told.
    await notifying(fake.ctx, org, () =>
      assign(db, org, OWNER, item.id, mine.version, {
        responsibleAccountId: ENGINEER.accountId,
        executingAgentId: null,
      }),
    );
    expect(fake.posts).toHaveLength(0);
  });

  it("a handoff into a status with a default assignment notifies the new responsible person", async () => {
    const org = "org-notice-3";
    const { item } = await task(org, "NOC");
    const fake = noticeCtx(db, AGENTS);
    const moved = await transition(db, org, OWNER, item.id, item.version, "in_progress");
    if (!("item" in moved)) throw new Error("gated");
    await notifying(fake.ctx, org, () =>
      transition(db, org, OWNER, item.id, moved.item.version, "testing"),
    );
    expect(fake.posts.map((p) => [p.accountId, p.kind, p.body])).toEqual([
      [
        QA.accountId,
        "collab.assigned",
        { zh: "QA agent正在处理。", en: "QA agent is working on it." },
      ],
    ]);
  });

  it("a default assignment matching several members asks the project owner to pick", async () => {
    const org = "org-notice-4";
    const { project, item } = await task(org, "NOD");
    await addMember(db, org, OWNER, project.id, "acct-qa2", {
      role: "member",
      functionLabel: "qa",
    });
    const fake = noticeCtx(db, AGENTS);
    const moved = await transition(db, org, ENGINEER, item.id, item.version, "in_progress");
    if (!("item" in moved)) throw new Error("gated");
    const done = await notifying(fake.ctx, org, () =>
      transition(db, org, ENGINEER, item.id, moved.item.version, "testing"),
    );
    if (!("item" in done)) throw new Error("gated");
    expect(done.item.responsible_account_id).toBe(item.responsible_account_id);
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0]).toMatchObject({
      accountId: OWNER.accountId,
      kind: "collab.handoff",
      title: { zh: "请选择 NOD-1 的负责人：Fix login", en: "Pick who gets NOD-1: Fix login" },
      link: "/p/collab/projects?item=NOD-1",
    });
    expect(fake.posts[0]?.body).toMatchObject({
      zh: expect.stringContaining("具备职能“qa”"),
      en: expect.stringContaining('function "qa"'),
    });
    expect(fake.effectKeys).toEqual([`${OWNER.accountId}:${fake.posts[0]?.dedupeKey}`]);
    expect((await activityOf(item.id)).map((a) => a.kind)).toContain("handoff_unresolved");
  });

  it("stop action unassigns the agent and records activity", async () => {
    const org = "org-notice-5";
    const { item } = await task(org, "NOE");
    const fake = noticeCtx(db, AGENTS);
    await notifying(fake.ctx, org, () =>
      assign(db, org, OWNER, item.id, item.version, {
        responsibleAccountId: ENGINEER.accountId,
        executingAgentId: "agent-eng",
      }),
    );
    const post = fake.posts[0];
    if (!post) throw new Error("no notice");

    // Someone who is neither the responsible person nor the owner cannot stop it.
    const refused = await fake.click(org, QA.accountId, post, "stop");
    expect(refused).toMatchObject({
      toast: { en: expect.stringMatching(/only the responsible/i) },
    });

    const result = await fake.click(org, ENGINEER.accountId, post, "stop");
    expect(result).toMatchObject({ toast: { en: "Agent stopped" } });
    const after = await db
      .selectFrom("items")
      .selectAll()
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(after.responsible_account_id).toBe(ENGINEER.accountId);
    expect(after.executing_agent_id).toBeNull();
    const last = (await activityOf(item.id)).filter((a) => a.kind === "assigned").at(-1);
    expect(last?.actor).toEqual({ accountId: ENGINEER.accountId });
    expect(last?.detail).toMatchObject({ to: { accountId: ENGINEER.accountId, agentId: null } });
    expect(fake.invalidations).toContainEqual({ orgId: org, contribution: "projects" });

    // At least once: a second click changes nothing.
    const again = await fake.click(org, ENGINEER.accountId, post, "stop");
    expect(again).toMatchObject({ toast: { en: expect.stringMatching(/no longer/i) } });
    const still = await db
      .selectFrom("items")
      .select("version")
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(still.version).toBe(after.version);
  });

  it("an old notice's stop never touches a newer assignment", async () => {
    const org = "org-notice-6";
    const { item } = await task(org, "NOF");
    const fake = noticeCtx(db, AGENTS);
    const first = await notifying(fake.ctx, org, () =>
      assign(db, org, OWNER, item.id, item.version, {
        responsibleAccountId: ENGINEER.accountId,
        executingAgentId: "agent-eng",
      }),
    );
    await assign(db, org, OWNER, item.id, first.version, {
      responsibleAccountId: QA.accountId,
      executingAgentId: "agent-qa",
    });
    const post = fake.posts[0];
    if (!post) throw new Error("no notice");
    // The project owner clicks the engineer's old notice (forwarded): QA's agent stays.
    await fake.click(org, OWNER.accountId, post, "stop");
    const after = await db
      .selectFrom("items")
      .selectAll()
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(after.executing_agent_id).toBe("agent-qa");
  });

  it("the request path marks the notice; a crash after the commit leaves it to the drain job", async () => {
    const org = "org-notice-7";
    const { item } = await task(org, "NOG");
    const fake = noticeCtx(db, AGENTS);
    const first = await notifying(fake.ctx, org, () =>
      assign(db, org, OWNER, item.id, item.version, {
        responsibleAccountId: ENGINEER.accountId,
        executingAgentId: "agent-eng",
      }),
    );
    const owed = () =>
      db
        .selectFrom("activity")
        .select(["id", "notified_at"])
        .where("item_id", "=", item.id)
        .where("kind", "=", "assigned")
        .orderBy("created_at")
        .execute();
    expect((await owed()).every((a) => a.notified_at !== null)).toBe(true);

    // The write commits, then the replica dies before its notice: nothing is posted.
    await assign(db, org, OWNER, item.id, first.version, {
      responsibleAccountId: QA.accountId,
      executingAgentId: "agent-qa",
    });
    expect(fake.posts).toHaveLength(1);
    // The drain job leaves fresh entries to their request path...
    await drainOrg(fake.ctx, { orgId: org, step: 0 });
    expect(fake.posts).toHaveLength(1);
    // ...and posts them once they are a minute old.
    await sql`UPDATE plugin_collab.activity SET created_at = now() - interval '2 minutes' WHERE item_id = ${item.id}`.execute(
      db,
    );
    await drainOrg(fake.ctx, { orgId: org, step: 0 });
    expect(fake.posts.map((p) => [p.accountId, p.kind])).toEqual([
      [ENGINEER.accountId, "collab.assigned"],
      [QA.accountId, "collab.assigned"],
    ]);
    expect((await owed()).every((a) => a.notified_at !== null)).toBe(true);
    await drainOrg(fake.ctx, { orgId: org, step: 0 });
    expect(fake.posts).toHaveLength(2);
  });

  it("creating an item whose first status matches several members asks the owner", async () => {
    const org = "org-notice-8";
    const project = await teamProject(db, org, "NOH");
    await addMember(db, org, OWNER, project.id, "acct-eng2", {
      role: "member",
      functionLabel: "engineering",
    });
    const fake = noticeCtx(db, AGENTS);
    const item = await notifying(fake.ctx, org, () =>
      createItem(db, org, ENGINEER, { projectId: project.id, type: "bug", title: "Crash" }),
    );
    expect(item.responsible_account_id).toBeNull();
    expect(fake.posts.map((p) => [p.accountId, p.kind, p.title])).toEqual([
      [
        OWNER.accountId,
        "collab.handoff",
        { zh: "请选择 NOH-1 的负责人：Crash", en: "Pick who gets NOH-1: Crash" },
      ],
    ]);
  });

  it("a malformed action payload gets a toast, not a failure", async () => {
    const org = "org-notice-9";
    const fake = noticeCtx(db, AGENTS);
    for (const payload of [
      undefined,
      "x",
      { itemId: "not-a-uuid", agentId: "a" },
      { itemId: "00000000-0000-0000-0000-000000000000" },
    ]) {
      const result = await dispatchAction({ ctx: fake.ctx, db }, {
        scope: "org",
        orgId: org,
        accountId: OWNER.accountId,
        role: "member",
        actionId: "inbox.stop-agent",
        payload,
      } as UiOrgActionArgs);
      expect(result).toMatchObject({ toast: { en: expect.stringMatching(/Reload the page/) } });
    }
  });
});
