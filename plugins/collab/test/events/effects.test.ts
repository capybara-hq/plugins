import { afterAll, beforeAll, expect, it } from "vitest";
import { comment, createItem } from "../../src/domain/items.js";
import { setItemWatching } from "../../src/domain/watchers.js";
import { type CollabDb, collabDb } from "../../src/store/db.js";
import { domainDb, ENGINEER, eventsOf, OWNER, OWNER_AGENT, teamProject } from "../domain/setup.js";
import { noticeCtx } from "../notices/fake.js";

let db: CollabDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await domainDb());
});
afterAll(async () => {
  await close();
});

it("stages the original trigger keys and the tool cause with the write", async () => {
  const orgId = "staged-trigger";
  const project = await teamProject(db, orgId, "STG");
  const item = await createItem(
    db,
    orgId,
    { ...OWNER_AGENT, causeHandle: "bound-cause" },
    {
      projectId: project.id,
      type: "task",
      title: "Durable",
    },
  );
  await setItemWatching(db, orgId, ENGINEER, item.id, true);
  const row = await comment(db, orgId, OWNER, item.id, "A comment");
  const events = await eventsOf(db, orgId, item.id);
  expect(events).toMatchObject([
    {
      type: "item.created",
      dedupeKey: `item.created-${item.id}-1`,
      cause: { handle: "bound-cause" },
    },
    {
      type: "item.commented",
      dedupeKey: `item.commented-${row.id}`,
      facts: { watchers: [ENGINEER.accountId] },
    },
  ]);
  expect(events[0]?.summary).toContain('STG-1 "Durable" was created');
});

it("a refused trigger rolls back the domain write", async () => {
  const orgId = "staged-trigger-rollback";
  const project = await teamProject(db, orgId, "STR");
  const fake = noticeCtx(db, {});
  const failing = collabDb(db, {
    ...fake.ctx,
    triggers: {
      ...fake.ctx.triggers,
      emit: async () => {
        throw new Error("cannot stage trigger");
      },
    },
  });
  await expect(
    createItem(failing, orgId, OWNER, {
      projectId: project.id,
      type: "task",
      title: "Rolled back",
    }),
  ).rejects.toThrow("cannot stage trigger");
  expect(await db.selectFrom("items").select("id").where("org_id", "=", orgId).execute()).toEqual(
    [],
  );
  expect(
    await db.selectFrom("activity").select("id").where("org_id", "=", orgId).execute(),
  ).toEqual([]);
});
