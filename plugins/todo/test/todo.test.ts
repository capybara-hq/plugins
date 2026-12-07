import { fileURLToPath } from "node:url";
import type {
  ExtensionContext,
  ToolCallContext,
  ToolHandler,
  ToolSpec,
} from "@capybara-hq/plugin-sdk";
import {
  CARD_BADGE_MAX,
  CARD_TEXT_MAX,
  ToolError,
  validateUiContributions,
  validateUiView,
} from "@capybara-hq/plugin-sdk";
import { createDualReplicaHarness, type Harness, startTestPostgres } from "@capybara-hq/testing";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import todo, {
  readSnapshot,
  readTodos,
  renderTodos,
  SNAPSHOTS_PER_CONVERSATION,
  tasksCardView,
  tasksSectionView,
  tasksView,
  todosBadge,
  todosCardText,
  writeHandler,
} from "../src/index.js";

const PLUGIN = fileURLToPath(new URL("../src/index.ts", import.meta.url));

let pgc: Awaited<ReturnType<typeof startTestPostgres>>;
const pools: Kysely<never>[] = [];

/** 一个「副本」的 db：独立连接池指向同一个 plugin_todo schema（与真实副本里的 ctx.db 等价）。 */
function replicaDb(h: Harness): ExtensionContext["db"] {
  const db = new Kysely<never>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: h.dbUrl, max: 2 }) }),
  });
  pools.push(db);
  return db.withSchema("plugin_todo") as unknown as ExtensionContext["db"];
}

const call = (conversationId: string): ToolCallContext => ({
  orgId: "org",
  accountId: "acc",
  agentId: "agent",
  conversationId,
  rootConversationId: conversationId,
  callId: "call-1",
  signal: new AbortController().signal,
});

const noUi = { invalidate: async () => {} };

const text = (r: Awaited<ReturnType<ToolHandler>>): string =>
  "content" in r && r.content[0]?.type === "text" ? r.content[0].text : "";

describe("todo", () => {
  it("registers write (allow, plugin__todo__write) and three places: panel, section, inline card", () => {
    const registered: { spec: ToolSpec; handler: ToolHandler }[] = [];
    const views: string[] = [];
    todo.setup({
      get db() {
        throw new Error("Database access during setup");
      },
      tools: {
        register: (spec: ToolSpec, handler: ToolHandler) => registered.push({ spec, handler }),
      },
      ui: { view: (id: string) => views.push(id) },
    } as unknown as ExtensionContext);
    expect(registered).toHaveLength(1);
    expect(registered[0]?.spec.name).toBe("write");
    expect(registered[0]?.spec.defaultPolicy).toBe("allow");
    expect(views).toEqual(["tasks-panel", "tasks-section", "tasks-card"]);
    // titled 待办 / Todos, never "tasks" (that reads as background or scheduled tasks)
    const title = { zh: "待办", en: "Todos" };
    expect(todo.ui).toEqual([
      { id: "tasks-panel", title, slot: "conversation.panel", kind: "view", icon: "list-checks" },
      {
        id: "tasks-section",
        title,
        slot: "conversation.properties.section",
        kind: "view",
        icon: "list-checks",
      },
      {
        id: "tasks-card",
        title,
        slot: "conversation.tool-result.card",
        kind: "view",
        icon: "list-checks",
      },
    ]);
    expect(todo.permissions?.ui).toEqual({
      views: ["tasks-panel", "tasks-section", "tasks-card"],
    });
    expect(validateUiContributions(todo.ui, todo.permissions)).toEqual([]);
  });

  const THREE = [
    { content: "Plan", status: "completed" as const, activeForm: "Planning" },
    { content: "Build", status: "in_progress" as const, activeForm: "Building" },
    { content: "Ship", status: "pending" as const, activeForm: "Shipping" },
  ];

  it("the section: badge done/total, items open the panel at their item", () => {
    const v = tasksSectionView(THREE);
    expect(validateUiView(v)).toEqual([]);
    expect(v).toEqual({
      badge: "1/3",
      open: { contribution: "tasks-panel" },
      blocks: [
        {
          type: "checklist",
          items: [
            { text: "Plan", status: "completed", open: { contribution: "tasks-panel", item: "0" } },
            {
              text: "Building",
              status: "in_progress",
              open: { contribution: "tasks-panel", item: "1" },
            },
            { text: "Ship", status: "pending", open: { contribution: "tasks-panel", item: "2" } },
          ],
        },
      ],
    });
  });

  it("the section of an empty list is a view with no blocks (the host does not draw it)", () => {
    const v = tasksSectionView([]);
    expect(validateUiView(v)).toEqual([]);
    expect(v).toEqual({ blocks: [] });
  });

  it("the inline card: the checklist with ⤢ opening the panel", () => {
    const v = tasksCardView(THREE);
    expect(validateUiView(v)).toEqual([]);
    expect(v.open).toEqual({ contribution: "tasks-panel" });
    expect(v.badge).toBe("1/3");
    expect(v.blocks).toHaveLength(1);
  });

  it("the panel: badge done/total, a checklist whose items carry ids (in progress shows activeForm)", () => {
    expect(
      tasksView([
        { content: "Plan", status: "completed", activeForm: "Planning" },
        { content: "Build", status: "in_progress", activeForm: "Building" },
        { content: "Ship", status: "pending", activeForm: "Shipping" },
      ]),
    ).toEqual({
      badge: "1/3",
      blocks: [
        {
          type: "checklist",
          items: [
            { text: "Plan", status: "completed", id: "0" },
            { text: "Building", status: "in_progress", id: "1" },
            { text: "Ship", status: "pending", id: "2" },
          ],
        },
      ],
    });
    // an empty list has no badge (no "0/0")
    expect(tasksView([])).toEqual({ blocks: [{ type: "checklist", items: [] }] });
  });

  it("渲染：[x] / [>] / [ ]，进行中显示 activeForm", () => {
    expect(
      renderTodos([
        { content: "Plan", status: "completed", activeForm: "Planning" },
        { content: "Build", status: "in_progress", activeForm: "Building" },
        { content: "Ship", status: "pending", activeForm: "Shipping" },
      ]),
    ).toBe("Todo list updated (3 items):\n[x] Plan\n[>] Building\n[ ] Ship");
  });

  it("write returns a pinned card with text: a Markdown list, one item per line", () => {
    expect(
      todosCardText([
        { content: "Plan", status: "completed", activeForm: "Planning" },
        { content: "Build", status: "in_progress", activeForm: "Building\nnow" },
        { content: "Ship", status: "pending", activeForm: "Shipping" },
      ]),
    ).toBe("Todos (1/3):\n\n- [x] Plan\n- [ ] **Building now** (in progress)\n- [ ] Ship");
    expect(todosCardText([])).toBe("The todo list is empty.");
  });

  it("the pinned card's badge is the views' badge, within CARD_BADGE_MAX, none on an empty list", () => {
    const todos = [
      { content: "Plan", status: "completed", activeForm: "Planning" },
      { content: "Build", status: "in_progress", activeForm: "Building" },
      { content: "Ship", status: "pending", activeForm: "Shipping" },
    ] as const;
    expect(todosBadge([...todos])).toBe("1/3");
    expect(todosBadge([...todos])).toBe(tasksView([...todos]).badge);
    expect(todosBadge([])).toBeUndefined();
    const most = Array.from({ length: 100 }, () => ({ ...todos[0] }));
    expect(todosBadge(most)).toBe("100/100");
    expect((todosBadge(most) ?? "").length).toBeLessThanOrEqual(CARD_BADGE_MAX);
  });

  it("the pinned card text is cut on whole items to CARD_TEXT_MAX", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({
      content: `Step ${i} ${"x".repeat(40)}`,
      status: "pending" as const,
      activeForm: "Working",
    }));
    const cut = todosCardText(many);
    expect(cut.length).toBeLessThanOrEqual(CARD_TEXT_MAX);
    const lines = cut.split("\n");
    expect(lines.at(-1)).toBe("- …");
    // whole items only: every list line before the mark is an item of the list
    const items = many.map((t) => `- [ ] ${t.content}`);
    for (const line of lines.slice(2, -1)) expect(items).toContain(line);
    expect(lines.length).toBeGreaterThan(10);
  });

  it("rejects invalid todos before touching the database or invalidating UI", async () => {
    const get = vi.fn(() => {
      throw new Error("Validation accessed the database");
    });
    const db = new Proxy({} as ExtensionContext["db"], { get });
    const invalidate = vi.fn(async () => {});
    const result = writeHandler(() => db, { invalidate })(
      { todos: [{ content: "x", status: "bogus", activeForm: "y" }] },
      call("c"),
    );

    await expect(result).rejects.toBeInstanceOf(ToolError);
    await expect(result).rejects.toThrow(/Invalid todos/);
    expect(get).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe("todo persistence across replicas", () => {
  let harness: Harness;
  let a: ExtensionContext["db"];
  let b: ExtensionContext["db"];

  beforeAll(async () => {
    pgc = await startTestPostgres();
    harness = await createDualReplicaHarness({ extensions: [PLUGIN], pgUrl: pgc.url });
    a = replicaDb(harness);
    b = replicaDb(harness);
  });

  afterAll(async () => {
    // Close pools before the harness drops its database.
    try {
      await Promise.all(pools.map((pool) => pool.destroy()));
    } finally {
      try {
        await harness?.stop();
      } finally {
        await pgc?.stop();
      }
    }
  });

  it("双副本：副本 A 写、副本 B 读一致；B 覆盖写后 A 读到新清单；会话互相隔离", async () => {
    const invalidated: unknown[] = [];
    const ui = { invalidate: async (t: unknown) => void invalidated.push(t) };
    const handlers = new Map<string, ToolHandler>();
    let invoking = false;
    await todo.setup({
      get db() {
        if (!invoking) throw new Error("Database access outside an invocation");
        return a;
      },
      tools: {
        register: (spec: ToolSpec, handler: ToolHandler) => handlers.set(spec.name, handler),
      },
      ui: { ...ui, view() {} },
    } as unknown as ExtensionContext);
    const writeA = handlers.get("write");
    if (!writeA) throw new Error("The write tool was not registered");
    const writeB = writeHandler(() => b, ui);

    const first = [
      { content: "Plan", status: "in_progress", activeForm: "Planning" },
      { content: "Build", status: "pending", activeForm: "Building" },
    ];
    invoking = true;
    const r1 = await writeA({ todos: first }, call("conv-1"));
    expect(text(r1)).toBe("Todo list updated (2 items):\n[>] Planning\n[ ] Build");
    // the display summary (never in the model context) and the refreshes after the write
    expect("display" in r1 && r1.display).toEqual({
      summary: { zh: "更新待办（2 项）", en: "Updated todos (2 items)" },
    });
    // the inline card under the call (display only), keyed by a snapshot of the list at this call
    const card1 = "card" in r1 ? r1.card : undefined;
    // pinned (the run's latest list stays in view), with the checklist as text for channels
    expect(card1).toEqual({
      view: "tasks-card",
      key: expect.any(String),
      placement: "pinned",
      text: "Todos (0/2):\n\n- [ ] **Planning** (in progress)\n- [ ] Build",
      badge: "0/2",
    });
    const key1 = card1?.key as string;
    expect(await readSnapshot(b, "conv-1", key1)).toEqual(first);
    // a snapshot is scoped by its conversation
    expect(await readSnapshot(b, "conv-2", key1)).toBeNull();
    expect(invalidated).toEqual(
      ["tasks-panel", "tasks-section", "tasks-card"].map((contribution) => ({
        orgId: "org",
        conversationId: "conv-1",
        contribution,
      })),
    );
    expect(await readTodos(b, "org", "conv-1")).toEqual(first);

    const second = [
      { content: "Plan", status: "completed", activeForm: "Planning" },
      { content: "Build", status: "in_progress", activeForm: "Building" },
    ];
    const r2 = await writeB({ todos: second }, call("conv-1"));
    expect(await readTodos(a, "org", "conv-1")).toEqual(second);
    // the first card keeps showing the list as of its call
    expect(await readSnapshot(a, "conv-1", key1)).toEqual(first);
    const key2 = ("card" in r2 ? r2.card?.key : undefined) as string;
    expect(key2).not.toBe(key1);
    expect(await readSnapshot(a, "conv-1", key2)).toEqual(second);

    expect(await readTodos(a, "org", "conv-2")).toEqual([]);
    await writeA({ todos: [] }, call("conv-1"));
    expect(await readTodos(b, "org", "conv-1")).toEqual([]);
  });

  it("refuses to read or overwrite the current list from a sibling org", async () => {
    const write = writeHandler(() => a, noUi);
    const original = [{ content: "Keep", status: "pending", activeForm: "Keeping" }];
    await write({ todos: original }, call("owned"));
    expect(await readTodos(b, "sibling", "owned")).toEqual([]);
    await expect(write({ todos: [] }, { ...call("owned"), orgId: "sibling" })).rejects.toThrow(
      /Check that the conversation is available/,
    );
    expect(await readTodos(b, "org", "owned")).toEqual(original);
  });

  it(`keeps the last ${SNAPSHOTS_PER_CONVERSATION} snapshots per conversation, with the org (final review m4)`, async () => {
    const write = writeHandler(() => a, noUi);
    const keys: string[] = [];
    for (let i = 0; i < SNAPSHOTS_PER_CONVERSATION + 3; i++) {
      const r = await write(
        { todos: [{ content: `t${i}`, status: "pending", activeForm: `T${i}` }] },
        call("capped"),
      );
      keys.push(("card" in r ? r.card?.key : undefined) as string);
    }
    await write({ todos: [] }, call("other"));
    const rows = (await (a as unknown as Kysely<Record<string, Record<string, unknown>>>)
      .selectFrom("snapshots")
      .select(["id", "org_id", "conversation_id"])
      .where("conversation_id", "in", ["capped", "other"])
      .execute()) as { id: string; org_id: string; conversation_id: string }[];
    const capped = rows.filter((r) => r.conversation_id === "capped");
    expect(capped).toHaveLength(SNAPSHOTS_PER_CONVERSATION);
    expect(rows.every((r) => r.org_id === "org")).toBe(true);
    // the oldest are gone (their cards fall back to the current list), the newest stay
    expect(await readSnapshot(a, "capped", keys[0] as string)).toBeNull();
    expect(await readSnapshot(a, "capped", keys.at(-1) as string)).toEqual([
      {
        content: `t${SNAPSHOTS_PER_CONVERSATION + 2}`,
        status: "pending",
        activeForm: `T${SNAPSHOTS_PER_CONVERSATION + 2}`,
      },
    ]);
    expect(rows.filter((r) => r.conversation_id === "other")).toHaveLength(1);
  });

  it("并发写同一会话：整表覆盖，最终是某一次完整的清单", async () => {
    const mk = (n: number) => [
      { content: `task ${n}`, status: "pending" as const, activeForm: `Doing ${n}` },
    ];
    await Promise.all([
      writeHandler(() => a, noUi)({ todos: mk(1) }, call("c")),
      writeHandler(() => b, noUi)({ todos: mk(2) }, call("c")),
    ]);
    const final = await readTodos(a, "org", "c");
    expect([mk(1), mk(2)]).toContainEqual(final);
  });
});
