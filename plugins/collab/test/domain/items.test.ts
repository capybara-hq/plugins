import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CollabError } from "../../src/domain/errors.js";
import {
  attachArtifact,
  comment,
  createItem,
  link,
  transition,
  updateItem,
} from "../../src/domain/items.js";
import type { CollabDb } from "../../src/store/db.js";
import { domainDb, ENGINEER, eventsOf, GUEST, OWNER, OWNER_AGENT, teamProject } from "./setup.js";

let db: CollabDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await domainDb());
});
afterAll(async () => {
  await close();
});

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof CollabError ? e.code : String(e)),
  );

describe("collab items", () => {
  it("parallel creates allocate distinct keys", async () => {
    const project = await teamProject(db, "org-keys", "KEYS");
    const items = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        createItem(db, "org-keys", OWNER, { projectId: project.id, type: "task", title: `t${i}` }),
      ),
    );
    const numbers = items.map((i) => i.number).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it("concurrent transition: second gets version_conflict", async () => {
    const project = await teamProject(db, "org-race", "RACE");
    const item = await createItem(db, "org-race", OWNER, {
      projectId: project.id,
      type: "task",
      title: "race",
    });
    const results = await Promise.all([
      code(transition(db, "org-race", OWNER, item.id, item.version, "in_progress")),
      code(transition(db, "org-race", OWNER, item.id, item.version, "canceled")),
    ]);
    expect(results.sort()).toEqual(["ok", "version_conflict"]);
    // A stale version after the move also conflicts.
    expect(
      await code(updateItem(db, "org-race", OWNER, item.id, item.version, { title: "x" })),
    ).toBe("version_conflict");
  });

  it("guest cannot create items", async () => {
    const project = await teamProject(db, "org-guest", "GST");
    expect(
      await code(
        createItem(db, "org-guest", GUEST, { projectId: project.id, type: "task", title: "no" }),
      ),
    ).toBe("forbidden");
    // A non-member does not learn that the project exists.
    expect(
      await code(
        createItem(
          db,
          "org-guest",
          { accountId: "stranger" },
          { projectId: project.id, type: "task", title: "no" },
        ),
      ),
    ).toBe("not_found");
    // Another org never sees the project.
    expect(
      await code(
        createItem(db, "org-other", OWNER, { projectId: project.id, type: "task", title: "no" }),
      ),
    ).toBe("not_found");
  });

  it("each write appends activity and an outbox row; only edits bump the version", async () => {
    const org = "org-writes";
    const project = await teamProject(db, org, "WR");
    const a = await createItem(db, org, OWNER_AGENT, {
      projectId: project.id,
      type: "task",
      title: "first",
      responsibleAccountId: OWNER.accountId,
      executingAgentId: "agent-pm",
    });
    const b = await createItem(db, org, OWNER, {
      projectId: project.id,
      type: "task",
      title: "second",
    });
    const updated = await updateItem(db, org, OWNER, a.id, a.version, {
      title: "renamed",
      priority: 1,
    });
    expect(updated.version).toBe(a.version + 1);
    await comment(db, org, OWNER, a.id, "looks good");
    await link(db, org, OWNER, { fromId: a.id, toId: b.id, kind: "blocks" });
    await link(db, org, OWNER, { fromId: a.id, toId: b.id, kind: "blocks" });
    const v1 = await attachArtifact(db, org, OWNER, a.id, {
      kind: "doc",
      name: "PRD",
      url: "https://x.test/1",
    });
    const v2 = await attachArtifact(db, org, OWNER, a.id, {
      kind: "doc",
      name: "PRD",
      url: "https://x.test/2",
    });
    expect([v1.version, v2.version]).toEqual([1, 2]);

    const rows = await eventsOf(db, org, a.id);
    expect(rows.map((r) => r.type)).toEqual([
      "item.created",
      "item.assigned",
      "item.updated",
      "item.commented",
      "item.updated",
      "item.updated",
      "item.updated",
    ]);
    expect(new Set(rows.map((r) => r.dedupeKey)).size).toBe(rows.length);
    expect(rows[1]?.audience).toEqual({ accountId: OWNER.accountId, agentId: "agent-pm" });
    expect(rows[0]?.cause).toEqual({ accountId: OWNER_AGENT.accountId });
    // No relative url in the subject: the kernel takes only absolute http(s) urls.
    expect(rows[0]?.subject).toEqual({ kind: "item", id: a.id, title: "WR-1 first" });
    expect(rows[0]?.facts).toMatchObject({ projectKey: "WR", itemType: "task", status: "todo" });

    const activity = await db
      .selectFrom("activity")
      .select("kind")
      .where("org_id", "=", org)
      .where("item_id", "=", a.id)
      .orderBy("created_at")
      .execute();
    expect(activity.map((r) => r.kind)).toEqual([
      "created",
      "updated",
      "commented",
      "linked",
      "artifact_attached",
      "artifact_attached",
    ]);
    const final = await db
      .selectFrom("items")
      .select("version")
      .where("id", "=", a.id)
      .executeTakeFirstOrThrow();
    // Comments, links and artifacts leave the version alone.
    expect(final.version).toBe(2);
    const keys = rows.map((r) => r.dedupeKey);
    const linked = await db
      .selectFrom("activity")
      .select("id")
      .where("item_id", "=", a.id)
      .where("kind", "=", "linked")
      .executeTakeFirstOrThrow();
    expect(keys).toContain(`item.updated-link-${linked.id}`);
    expect(keys).toContain(`item.updated-artifact-${v2.id}`);
  });

  it("an update with the version from before a comment still succeeds", async () => {
    const org = "org-comment";
    const project = await teamProject(db, org, "CMT");
    const item = await createItem(db, org, OWNER, {
      projectId: project.id,
      type: "task",
      title: "t",
    });
    const c = await comment(db, org, ENGINEER, item.id, "first!");
    const updated = await updateItem(db, org, OWNER, item.id, item.version, { title: "renamed" });
    expect(updated.version).toBe(item.version + 1);
    const rows = await eventsOf(db, org, item.id);
    expect(rows.map((r) => r.dedupeKey)).toContain(`item.commented-${c.id}`);
  });

  it("refuses input over the caps and unsafe artifact references", async () => {
    const org = "org-caps";
    const project = await teamProject(db, org, "CAPS");
    const create = (extra: Record<string, unknown>) =>
      code(
        createItem(db, org, OWNER, { projectId: project.id, type: "task", title: "t", ...extra }),
      );
    expect(await create({ title: "x".repeat(201) })).toBe("invalid_input");
    expect(await create({ description: "x".repeat(50_001) })).toBe("invalid_input");
    expect(await create({ labels: Array.from({ length: 21 }, (_, i) => `l${i}`) })).toBe(
      "invalid_input",
    );
    expect(await create({ labels: ["x".repeat(51)] })).toBe("invalid_input");
    const item = await createItem(db, org, OWNER, {
      projectId: project.id,
      type: "task",
      title: "t",
    });
    expect(await code(comment(db, org, OWNER, item.id, "x".repeat(20_001)))).toBe("invalid_input");
    expect(
      await code(
        updateItem(db, org, OWNER, item.id, item.version, { fields: { big: "x".repeat(17_000) } }),
      ),
    ).toBe("invalid_input");
    const attach = (ref: { url: string }) =>
      code(attachArtifact(db, org, OWNER, item.id, { kind: "doc", name: "n", ...ref }));
    expect(await attach({ url: "javascript:alert(1)" })).toBe("invalid_input");
    expect(await attach({ url: "/relative" })).toBe("invalid_input");
    expect(await attach({ url: "https://example.com/prd.pdf" })).toBe("ok");
  });

  it("stores, updates, clears, and emits due dates while refusing invalid calendar days", async () => {
    const org = "org-due";
    const project = await teamProject(db, org, "DUE");
    expect(
      await code(
        createItem(db, org, OWNER, {
          projectId: project.id,
          type: "task",
          title: "bad",
          dueDate: "2026-02-29",
        }),
      ),
    ).toBe("invalid_input");
    const created = await createItem(db, org, OWNER, {
      projectId: project.id,
      type: "task",
      title: "release",
      dueDate: "2026-12-31",
    });
    const same = await updateItem(db, org, OWNER, created.id, created.version, {
      dueDate: "2026-12-31",
    });
    expect(same.version).toBe(created.version);
    const moved = await updateItem(db, org, OWNER, created.id, created.version, {
      dueDate: "2027-01-15",
    });
    expect(moved.version).toBe(created.version + 1);
    const cleared = await updateItem(db, org, OWNER, moved.id, moved.version, { dueDate: null });
    expect(cleared.due_date).toBeNull();
    const outbox = await eventsOf(db, org, created.id);
    expect(outbox.map((r) => (r.facts as { dueDate?: string }).dueDate)).toEqual([
      "2026-12-31",
      "2027-01-15",
      undefined,
    ]);
  });
});
