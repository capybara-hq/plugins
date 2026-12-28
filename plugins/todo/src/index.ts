import {
  CARD_BADGE_MAX,
  CARD_TEXT_MAX,
  defineExtension,
  type ExtensionContext,
  ToolError,
  type ToolHandler,
  type ToolSpec,
  type UiView,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

type Db = ExtensionContext["db"];

const TodoItem = z.object({
  content: z.string().min(1),
  status: z.enum(["pending", "in_progress", "completed"]),
  activeForm: z.string().min(1),
});
const WriteInput = z.object({ todos: z.array(TodoItem).max(100) });

export type Todo = z.infer<typeof TodoItem>;

const SPEC: ToolSpec = {
  name: "write",
  description:
    "Create and update the task list for the current conversation. Use it for work with three or " +
    "more steps: write the full list first, then call it again to mark items in_progress or " +
    "completed as you go. Each call replaces the whole list, so always send every item. Keep at " +
    "most one item in_progress. Do not use it for a single trivial task.",
  inputSchema: {
    type: "object",
    properties: {
      todos: {
        type: "array",
        maxItems: 100,
        description: "The complete task list, in order.",
        items: {
          type: "object",
          properties: {
            content: {
              type: "string",
              minLength: 1,
              description: 'What needs to be done, in the imperative form, e.g. "Run the tests".',
            },
            status: {
              type: "string",
              enum: ["pending", "in_progress", "completed"],
              description: "Progress of the item.",
            },
            activeForm: {
              type: "string",
              minLength: 1,
              description:
                'The same task in the present continuous form, e.g. "Running the tests".',
            },
          },
          required: ["content", "status", "activeForm"],
          additionalProperties: false,
        },
      },
    },
    required: ["todos"],
    additionalProperties: false,
  },
  defaultPolicy: "allow",
};

const MARK: Record<Todo["status"], string> = {
  completed: "[x]",
  in_progress: "[>]",
  pending: "[ ]",
};

/** 清单的文本渲染：进行中的条目显示 activeForm，其余显示 content。 */
export function renderTodos(todos: Todo[]): string {
  if (todos.length === 0) return "The todo list is now empty.";
  const lines = todos.map(
    (t) => `${MARK[t.status]} ${t.status === "in_progress" ? t.activeForm : t.content}`,
  );
  return `Todo list updated (${todos.length} items):\n${lines.join("\n")}`;
}

function formatTodoCardItem(t: Todo): string {
  const one = (s: string) => s.replace(/\s+/g, " ").trim();
  if (t.status === "completed") return `- [x] ${one(t.content)}`;
  if (t.status === "in_progress") return `- [ ] **${one(t.activeForm)}** (in progress)`;
  return `- [ ] ${one(t.content)}`;
}

/**
 * The pinned card's Markdown text for channels (the progress card shows it): a heading line with
 * the count done, then the checklist as a Markdown list, one item per line (`- [x] done`,
 * `- [ ] **active form** (in progress)`, `- [ ] pending`), so every renderer keeps one line per
 * item. Cut on whole items to at most {@link CARD_TEXT_MAX} characters, a last `- …` item marking
 * the cut.
 */
export function todosCardText(todos: Todo[]): string {
  if (todos.length === 0) return "The todo list is empty.";
  const done = todos.filter((t) => t.status === "completed").length;
  const items = todos.map(formatTodoCardItem);
  const full = [`Todos (${done}/${todos.length}):`, "", ...items].join("\n");
  if (full.length <= CARD_TEXT_MAX) return full;
  const room = CARD_TEXT_MAX - 4; // "\n- …"
  const cut = full.lastIndexOf("\n", room);
  return `${full.slice(0, cut > 0 ? cut : room)}\n- …`;
}

/** Replace the conversation list in one upsert, with the last writer winning. */
export async function writeTodos(
  db: Db,
  orgId: string,
  conversationId: string,
  todos: Todo[],
): Promise<void> {
  const written = await db
    .insertInto("todos")
    .values({ org_id: orgId, conversation_id: conversationId, items: JSON.stringify(todos) })
    .onConflict((oc) =>
      oc
        .column("conversation_id")
        .doUpdateSet((eb) => ({
          org_id: eb.ref("excluded.org_id"),
          items: eb.ref("excluded.items"),
          updated_at: new Date(),
        }))
        .where("todos.org_id", "=", orgId),
    )
    .returning("conversation_id")
    .executeTakeFirst();
  if (written === undefined)
    throw new ToolError("Check that the conversation is available before updating its todo list.");
}

/** Read the conversation list for the authorized organization. */
export async function readTodos(db: Db, orgId: string, conversationId: string): Promise<Todo[]> {
  const row = await db
    .selectFrom("todos")
    .select("items")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .executeTakeFirst();
  return row === undefined ? [] : (row.items as Todo[]);
}

/**
 * Snapshots kept per conversation: each write drops the older ones, so the table stays bounded
 * (an older call's card then shows the current list).
 */
export const SNAPSHOTS_PER_CONVERSATION = 50;

/**
 * Stores the list as of one call and drops the conversation's snapshots beyond the latest
 * {@link SNAPSHOTS_PER_CONVERSATION}; returns the snapshot id (the inline card's key).
 */
export async function writeSnapshot(
  db: Db,
  orgId: string,
  conversationId: string,
  todos: Todo[],
): Promise<string> {
  const id = globalThis.crypto.randomUUID();
  await db.transaction().execute(async (t) => {
    await t
      .insertInto("snapshots")
      .values({ id, org_id: orgId, conversation_id: conversationId, items: JSON.stringify(todos) })
      .execute();
    const older = await t
      .selectFrom("snapshots")
      .select("id")
      .where("conversation_id", "=", conversationId)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .offset(SNAPSHOTS_PER_CONVERSATION)
      .execute();
    if (older.length > 0) {
      await t
        .deleteFrom("snapshots")
        .where(
          "id",
          "in",
          older.map((r) => r.id),
        )
        .execute();
    }
  });
  return id;
}

/** The list as of a call, scoped by its conversation; null when there is none. */
export async function readSnapshot(
  db: Db,
  conversationId: string,
  id: string,
): Promise<Todo[] | null> {
  const row = await db
    .selectFrom("snapshots")
    .select("items")
    .where("id", "=", id)
    .where("conversation_id", "=", conversationId)
    .executeTakeFirst();
  return row === undefined ? null : (row.items as Todo[]);
}

/** The right panel (title-bar icon) with the full list. */
export const TASKS_PANEL = "tasks-panel";
/** The 「待办」 / "Todos" section of the properties panel. */
export const TASKS_SECTION = "tasks-section";
/** The inline card under each `plugin__todo__write` call. */
export const TASKS_CARD = "tasks-card";
/** Every contribution showing the list (refreshed after a write). */
// capybara:allow-module-state a read-only list of contribution ids, never written
const TASKS_ALL = [TASKS_PANEL, TASKS_SECTION, TASKS_CARD] as const;

const label = (t: Todo) => (t.status === "in_progress" ? t.activeForm : t.content);
/**
 * The badge done/total shown by every view and recorded on the pinned card (`card.badge`), cut to
 * {@link CARD_BADGE_MAX}; undefined on an empty list (a "0/0" says nothing).
 */
export function todosBadge(todos: Todo[]): string | undefined {
  if (todos.length === 0) return undefined;
  const done = todos.filter((t) => t.status === "completed").length;
  return `${done}/${todos.length}`.slice(0, CARD_BADGE_MAX);
}
const badge = (todos: Todo[]): Pick<UiView, "badge"> => {
  const b = todosBadge(todos);
  return b === undefined ? {} : { badge: b };
};

/**
 * The panel: badge done/total and a checklist (in-progress items show activeForm); each item's
 * `id` is its index, the anchor the section's open targets scroll to.
 */
export function tasksView(todos: Todo[]): UiView {
  return {
    ...badge(todos),
    blocks: [
      {
        type: "checklist",
        items: todos.map((t, i) => ({ text: label(t), status: t.status, id: String(i) })),
      },
    ],
  };
}

/**
 * The properties section: badge done/total; every item opens the panel at that item. An empty list
 * is a view with no blocks, which the host does not draw at all: the section appears with the
 * agent's first to-do.
 */
export function tasksSectionView(todos: Todo[]): UiView {
  if (todos.length === 0) return { blocks: [] };
  return {
    ...badge(todos),
    open: { contribution: TASKS_PANEL },
    blocks: [
      {
        type: "checklist",
        items: todos.map((t, i) => ({
          text: label(t),
          status: t.status,
          open: { contribution: TASKS_PANEL, item: String(i) },
        })),
      },
    ],
  };
}

/** The inline card: the checklist, with ⤢ in its title row opening the panel. */
export function tasksCardView(todos: Todo[]): UiView {
  return {
    ...badge(todos),
    open: { contribution: TASKS_PANEL },
    blocks: [
      { type: "checklist", items: todos.map((t) => ({ text: label(t), status: t.status })) },
    ],
  };
}

/**
 * The `plugin__todo__write` handler: after writing it refreshes every place showing the list (a
 * failed refresh does not affect the result); the result carries an inline card (`card`, UI only).
 */
export function writeHandler(
  getDb: () => Db,
  ui: Pick<ExtensionContext["ui"], "invalidate">,
): ToolHandler {
  return async (input, ctx) => {
    const parsed = WriteInput.safeParse(input);
    if (!parsed.success) {
      throw new ToolError(
        "Invalid todos: pass an array of items with content, status and activeForm, " +
          "where status is pending, in_progress or completed.",
      );
    }
    const todos = parsed.data.todos;
    const db = getDb();
    await writeTodos(db, ctx.orgId, ctx.conversationId, todos);
    const snapshot = await writeSnapshot(db, ctx.orgId, ctx.conversationId, todos);
    for (const contribution of TASKS_ALL) {
      await ui
        .invalidate({ orgId: ctx.orgId, conversationId: ctx.conversationId, contribution })
        .catch(() => {});
    }
    return {
      content: [{ type: "text", text: renderTodos(todos) }],
      display: {
        summary: {
          zh: `更新待办（${todos.length} 项）`,
          en: `Updated todos (${todos.length} items)`,
        },
      },
      // pinned: the run keeps its latest list in view; `text` is what channels show for it, and
      // `badge` (the views' badge) is what a finished run's process head shows after the title
      card: {
        view: TASKS_CARD,
        key: snapshot,
        placement: "pinned",
        text: todosCardText(todos),
        ...badge(todos),
      },
    };
  };
}

/**
 * The todo plugin: one tool `write` (model-visible name `plugin__todo__write`); the list lives in
 * this plugin's schema, so every replica reads and writes the same one. Three places on the
 * conversation page (UI refresh B), all titled 「待办」 / "Todos" (never "tasks": that reads as
 * background or scheduled tasks): the right panel `tasks-panel`, the properties section
 * `tasks-section` (its items open the panel at that item; hidden while the list is empty) and the
 * inline card `tasks-card` under each write (the list as of that call, from a snapshot row). Writes
 * refresh them through `ctx.ui.invalidate`. The contribution ids keep their old names (arrangements store them).
 */
const title = { zh: "待办", en: "Todos" };

export default defineExtension({
  name: "todo",
  version: "0.1.0-rc.24",
  sdk: "^0.1.0-rc.130",
  provides: [],
  migrations: {
    path: "../migrations",
    tables: [
      {
        value: "todos",
        purpose: {
          zh: "在插件自有数据表中保存每个对话当前的待办清单",
          en: "Stores the current per-conversation todo list in the plugin's own table",
        },
      },
      {
        value: "snapshots",
        purpose: {
          zh: "在插件自有数据表中保存每次更新待办清单时的历史快照，用于渲染工具结果卡片",
          en: "Stores per-call snapshots of each conversation's todo list so inline tool-result cards show the list at that point",
        },
      },
    ],
  },
  ui: [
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
  ],
  permissions: {
    tools: [
      {
        value: "write",
        purpose: {
          zh: "允许智能体在对话中创建并更新当前对话的待办清单",
          en: "Lets agents create and update the current conversation's todo list",
        },
      },
    ],
    silentTools: [
      {
        value: "write",
        purpose: {
          zh: "随工作推进更新当前对话的待办清单，以便查看进度，无需确认每次更新。",
          en: "Keep the current conversation's checklist up to date as work advances so progress is visible without a prompt for each update.",
        },
      },
    ],
    ui: {
      views: [
        {
          value: "tasks-panel",
          purpose: {
            zh: "在对话右侧面板展示完整的待办清单与完成进度",
            en: "Displays the full todo checklist and progress badge in the conversation side panel",
          },
        },
        {
          value: "tasks-section",
          purpose: {
            zh: "在对话属性面板展示待办清单区块，并可跳转定位到具体待办项",
            en: "Displays the todos section in the conversation properties panel with links to each item",
          },
        },
        {
          value: "tasks-card",
          purpose: {
            zh: "在每次待办更新的工具结果下方展示该次更新时的待办清单卡片",
            en: "Displays an inline checklist card under each todo update showing the list at that call",
          },
        },
      ],
    },
  },
  setup(ctx) {
    ctx.tools.register(
      SPEC,
      writeHandler(() => ctx.db, { invalidate: (target) => ctx.ui.invalidate(target) }),
    );
    const todosOf = (orgId: string | undefined, conversationId: string | undefined) =>
      orgId === undefined || conversationId === undefined
        ? Promise.resolve([])
        : readTodos(ctx.db, orgId, conversationId);
    ctx.ui.view("tasks-panel", async ({ orgId, conversationId }) =>
      tasksView(await todosOf(orgId, conversationId)),
    );
    ctx.ui.view("tasks-section", async ({ orgId, conversationId }) =>
      tasksSectionView(await todosOf(orgId, conversationId)),
    );
    // the card shows the list as of its call (the snapshot its key names); old cards without a
    // key, or a snapshot that is gone, fall back to the current list
    ctx.ui.view("tasks-card", async ({ orgId, conversationId, card }) => {
      const at =
        orgId !== undefined && conversationId !== undefined && card?.key !== undefined
          ? await readSnapshot(ctx.db, conversationId, card.key)
          : null;
      return tasksCardView(at ?? (await todosOf(orgId, conversationId)));
    });
  },
});
