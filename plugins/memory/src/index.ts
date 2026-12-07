import {
  CONTEXT_EXTENSION_POINT,
  type ContextProvider,
  defineExtension,
} from "@capybara-hq/plugin-sdk";
import { registerCleanup } from "./cleanup.js";
import { provideMemoryContext } from "./context.js";
import { EMBED_QUEUE, type EmbedJob, runEmbedJob } from "./embed.js";
import { PAGE, registerPage } from "./page.js";
import { registerTools } from "./tools.js";

/**
 * Memory for agents, modelled on Claude Code's memory: each (agent, member) pair in an org keeps
 * memories under `<type>/…/<name>.md`; at run start the model gets an index of them (`context@1`),
 * and reads, searches and changes them with the memory tools. Only in one-to-one conversations
 * (web and channel DMs) of non-guest members, with the conversation's owner.
 */
export default defineExtension({
  name: "memory",
  version: "0.1.0-rc.16",
  sdk: "^0.1.0-rc.108",
  provides: [
    {
      value: CONTEXT_EXTENSION_POINT,
      purpose: {
        zh: "在对话开始时向智能体提供该成员的记忆索引上下文",
        en: "Provides an index of each member's saved memories as context at the start of agent runs",
      },
    },
  ],
  ui: [
    {
      id: PAGE,
      title: { zh: "记忆", en: "Memory" },
      slot: "org.page",
      kind: "component",
      icon: "book",
    },
  ],
  permissions: {
    queue: {
      purpose: {
        en: "Generate and refresh memory embeddings in background jobs, and retry failed embedding work.",
        zh: "通过后台任务生成及更新记忆的向量，并重试失败的向量生成任务。",
      },
    },
    client: {
      purpose: {
        zh: "在浏览器中加载记忆管理页面组件与关系图视图",
        en: "Loads the browser client bundle for the memory management page and graph view",
      },
    },
    ui: {
      components: [
        {
          value: PAGE,
          purpose: {
            zh: "在组织内提供成员记忆的浏览、搜索、编辑与管理页面",
            en: "Renders the memory page for browsing, searching, editing, and managing saved memories",
          },
        },
      ],
    },
    tools: [
      {
        value: "view",
        purpose: {
          zh: "允许智能体按路径读取当前成员保存的记忆内容",
          en: "Lets agents read a saved memory by path for the current member",
        },
      },
      {
        value: "search",
        purpose: {
          zh: "允许智能体通过关键词与语义向量检索当前成员的相关记忆",
          en: "Lets agents search the current member's memories by keywords and semantic similarity",
        },
      },
      {
        value: "write",
        purpose: {
          zh: "允许智能体为当前成员创建或覆盖保存新的记忆条目",
          en: "Lets agents create or overwrite a saved memory for the current member",
        },
      },
      {
        value: "edit",
        purpose: {
          zh: "允许智能体对当前成员已有的记忆条目进行局部修改",
          en: "Lets agents apply targeted edits to an existing memory for the current member",
        },
      },
      {
        value: "delete",
        purpose: {
          zh: "允许智能体删除当前成员过时或不再需要的记忆条目",
          en: "Lets agents delete an outdated or unneeded memory for the current member",
        },
      },
    ],
    silentTools: [
      {
        covers: ["view", "search"],
        purpose: {
          zh: "查阅当前成员与智能体范围内的已保存信息，以在后续工作中使用历史背景，无需反复询问。",
          en: "Recall saved context scoped to the current member and agent so ongoing work can use prior information without repeatedly asking the member.",
        },
      },
      {
        value: "write",
        purpose: {
          zh: "为当前成员和智能体创建或整篇替换跨对话记忆，方便后续对话复用。",
          en: "Create or replace an entire saved memory for the current member and agent so it can be reused across conversations.",
        },
      },
      {
        value: "edit",
        purpose: {
          zh: "替换或移除当前成员和智能体的记忆中唯一匹配的片段，以便局部修正。",
          en: "Correct a saved memory for the current member and agent by replacing or removing a uniquely matching passage.",
        },
      },
    ],
    hooks: [
      {
        value: "org.member_removed",
        purpose: {
          zh: "在成员移出组织时自动清理该成员名下的所有记忆与归属记录",
          en: "Deletes a member's memories and owner records when they are removed from an organization",
        },
      },
      {
        value: "agent.deleted",
        purpose: {
          zh: "在智能体被删除时自动清理该智能体关联的记忆与归属记录",
          en: "Deletes memories and owner records owned by an agent when that agent is deleted",
        },
      },
      {
        value: "org.deleted",
        purpose: {
          zh: "在组织被删除时自动清理该组织下的所有记忆、关联与访问日志",
          en: "Deletes all memories, links, and access logs belonging to an organization when it is deleted",
        },
      },
    ],
    models: [
      {
        value: {
          purpose: "memory.embed",
          kind: "embedding",
          label: { zh: "记忆检索", en: "Memory search" },
        },
        purpose: {
          zh: "为记忆条目和检索词生成文本向量，支持语义检索与相似记忆推荐",
          en: "Generates text embeddings for memory entries and search queries to support semantic search and related memories",
        },
      },
    ],
  },
  migrations: {
    path: "../migrations",
    tables: [
      {
        value: "memories",
        purpose: {
          zh: "保存每位成员与各智能体之间的记忆内容、分词索引与向量数据",
          en: "Stores saved memories, full-text tokens, and embeddings for each member and agent pair",
        },
      },
      {
        value: "memory_links",
        purpose: {
          zh: "保存记忆条目之间通过双向链接语法建立的引用关系",
          en: "Stores cross-reference links parsed between memory entries",
        },
      },
      {
        value: "memory_neighbors",
        purpose: {
          zh: "缓存每条记忆在向量空间中的语义近邻，用于记忆页的关系图展示",
          en: "Caches top semantic neighbor matches between memories for the memory page graph",
        },
      },
      {
        value: "owners",
        purpose: {
          zh: "记录出现过的成员与智能体展示名称，供记忆管理页面分组显示",
          en: "Stores display names of seen members and agents so the memory page can label groups without extra kernel lookups",
        },
      },
      {
        value: "admin_access_log",
        purpose: {
          zh: "记录组织管理员查看或删除他人记忆的审计日志",
          en: "Records an audit log whenever an organization admin views or deletes another member's memories",
        },
      },
    ],
  },
  setup(ctx) {
    // (re-)embeds one memory: after a failed or slow embedding at write, and for stale vectors
    ctx.queue.define<EmbedJob>(EMBED_QUEUE, (job) => runEmbedJob(ctx, job));
    // view, search, write, edit, delete (declared in permissions.tools; specs in tools.ts)
    registerTools(ctx);
    const provider: ContextProvider = { provide: (req) => provideMemoryContext(ctx.db, req) };
    ctx.provide(CONTEXT_EXTENSION_POINT, provider);
    // member, agent and org removal delete the memories they owned
    registerCleanup(ctx);
    // the memory page's data and actions (the client component draws it)
    registerPage(ctx);
  },
});
