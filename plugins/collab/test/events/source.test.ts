import {
  type ExtensionContext,
  TRIGGER_SOURCE_EXTENSION_POINT,
  type TriggerSource,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EVENT_TYPES } from "../../src/constants.js";
import { createItem } from "../../src/domain/items.js";
import { removeMember } from "../../src/domain/projects.js";
import { EVENT_DECLARATIONS } from "../../src/events/declarations.js";
import { createTriggerSource } from "../../src/events/source.js";
import collab from "../../src/index.js";
import type { CollabDb } from "../../src/store/db.js";
import { domainDb, ENGINEER, GUEST, OWNER, QA, teamProject } from "../domain/setup.js";

let db: CollabDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await domainDb());
});
afterAll(async () => {
  await close();
});

describe("collab trigger source", () => {
  it("registers without a database and uses it when checking item visibility", async () => {
    const orgId = "org-isolated-setup";
    const project = await teamProject(db, orgId, "ISO");
    const item = await createItem(db, orgId, OWNER, {
      projectId: project.id,
      type: "task",
      title: "Visible after setup",
    });
    const providers = new Map<unknown, unknown>();
    let invoking = false;
    await collab.setup({
      get db() {
        if (!invoking) throw new Error("Database access outside an invocation");
        return db;
      },
      get kv() {
        throw new Error("Unexpected kv access");
      },
      get bus() {
        throw new Error("Unexpected bus access");
      },
      get storage() {
        throw new Error("Unexpected storage access");
      },
      tools: { register() {} },
      queue: {
        define() {},
        add() {
          throw new Error("Queue write during setup");
        },
      },
      ui: { action() {}, query() {} },
      hooks: { on() {} },
      provide: (point: unknown, impl: unknown) => providers.set(point, impl),
    } as unknown as ExtensionContext);
    const source = providers.get(TRIGGER_SOURCE_EXTENSION_POINT) as TriggerSource;
    expect(source.events()).toBe(EVENT_DECLARATIONS);
    invoking = true;
    await expect(
      source.visible({
        orgId,
        accountIds: [OWNER.accountId, "outsider"],
        subject: { kind: "item", id: item.id, title: item.title },
      }),
    ).resolves.toEqual([OWNER.accountId]);
  });

  it("declares every emitted type with the filterable facts; assignment and answers are directed", () => {
    const source = createTriggerSource(() => db);
    const events = source.events();
    expect(events.map((e) => e.type)).toEqual([...EVENT_TYPES]);
    expect(events).toBe(EVENT_DECLARATIONS);
    const directed = events.filter((e) => e.directed).map((e) => e.type);
    expect(directed.sort()).toEqual(["decision.answered", "item.assigned", "item.unassigned"]);
    for (const e of events) {
      expect(Object.keys(e.facts).sort()).toEqual(
        [
          "changedFields",
          "dueDate",
          "executingAgentId",
          "itemType",
          "labels",
          "priority",
          "projectKey",
          "responsibleAccountId",
          "status",
          "statusCategory",
          "watchers",
        ].sort(),
      );
      expect(e.facts.watchers?.type).toBe("string[]");
      for (const f of Object.values(e.facts)) expect(f.filterable).toBe(true);
      expect(e.name.zh && e.name.en).toBeTruthy();
    }
  });

  it("removed member is not visible", async () => {
    const org = "org-vis";
    const project = await teamProject(db, org, "VIS");
    const item = await createItem(db, org, OWNER, {
      projectId: project.id,
      type: "task",
      title: "seen",
    });
    const source = createTriggerSource(() => db);
    const subject = { kind: "item", id: item.id, title: "VIS-1 seen" };
    const all = [OWNER.accountId, ENGINEER.accountId, QA.accountId, GUEST.accountId, "acct-out"];
    expect((await source.visible({ orgId: org, accountIds: all, subject })).sort()).toEqual(
      [OWNER.accountId, ENGINEER.accountId, QA.accountId, GUEST.accountId].sort(),
    );
    await removeMember(db, org, OWNER, project.id, QA.accountId);
    const after = await source.visible({ orgId: org, accountIds: all, subject });
    expect(after).not.toContain(QA.accountId);
    expect(after).toContain(ENGINEER.accountId);
    // Another org, another kind or a malformed id sees nothing.
    expect(await source.visible({ orgId: "org-other", accountIds: all, subject })).toEqual([]);
    expect(
      await source.visible({ orgId: org, accountIds: all, subject: { ...subject, kind: "doc" } }),
    ).toEqual([]);
    expect(
      await source.visible({ orgId: org, accountIds: all, subject: { ...subject, id: "nope" } }),
    ).toEqual([]);
  });

  it("links a subject to the in-app item page", async () => {
    const org = "org-link";
    const project = await teamProject(db, org, "LNK");
    const item = await createItem(db, org, OWNER, {
      projectId: project.id,
      type: "task",
      title: "linked",
    });
    const source = createTriggerSource(() => db);
    const subject = { kind: "item", id: item.id, title: "LNK-1 linked" };
    expect(await source.subjectLink?.({ orgId: org, subject })).toBe(
      "/p/collab/projects?item=LNK-1",
    );
    expect(await source.subjectLink?.({ orgId: "org-other", subject })).toBeNull();
    expect(await source.subjectLink?.({ orgId: org, subject: { ...subject, id: "x" } })).toBeNull();
  });
});
