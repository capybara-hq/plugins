import { defineExtension, TRIGGER_SOURCE_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { AGENT_ITEMS, ITEM_PANEL, ITEM_PROPERTIES, PROJECTS } from "./constants.js";
import { registerDecisionQueue } from "./decisions-queue.js";
// Registers the inbox.answer UI action (before registerUiActions runs).
import "./decisions/actions.js";
import { registerLifecycle } from "./lifecycle.js";
// Registers the inbox.stop-agent UI action (before registerUiActions runs).
import "./notify.js";
// Registers the page actions (before registerUiActions runs).
import "./page/actions.js";
import { createTriggerSource } from "./events/source.js";
import { registerQueries } from "./page/queries.js";
import { collabDb } from "./store/db.js";
import { registerTools } from "./tools/index.js";
import { registerUiActions } from "./ui/actions.js";

/**
 * A project tracker for people and agents: projects, items (requirement, task, bug) with
 * workflows and gates, assignment to a person and an agent, decisions and artifacts. It emits
 * events automations react to (`trigger-source@1`), posts inbox items and serves its own pages.
 */
export default defineExtension({
  name: "collab",
  version: "0.1.0-rc.17",
  sdk: "^0.1.0-rc.108",
  provides: [
    {
      value: TRIGGER_SOURCE_EXTENSION_POINT,
      purpose: {
        zh: "向平台自动化提供协作事项和决策相关的触发事件源与选项查询",
        en: "Supplies collaboration item and decision event sources and filter options to platform automations",
      },
    },
  ],
  ui: [
    {
      id: PROJECTS,
      title: { zh: "项目", en: "Projects" },
      slot: "org.page",
      kind: "component",
      frame: "page",
      nav: "primary",
      icon: "layout-grid",
    },
    {
      id: ITEM_PANEL,
      title: { zh: "事项", en: "Item" },
      slot: "conversation.panel",
      kind: "component",
    },
    {
      id: ITEM_PROPERTIES,
      title: { zh: "事项属性", en: "Item properties" },
      slot: "conversation.properties.section",
      kind: "component",
    },
    {
      id: AGENT_ITEMS,
      title: { zh: "事项", en: "Items" },
      slot: "agent.detail.section",
      kind: "component",
    },
  ],
  permissions: {
    queue: {
      purpose: {
        en: "Run scheduled decision reminders, escalations, and expiration jobs across replicas.",
        zh: "在多个副本间执行定时的决议提醒、升级通知和到期处理任务。",
      },
    },
    outbox: {
      purpose: {
        en: "Commit scheduled decision jobs and inbox notification resolutions together with decision changes.",
        zh: "将定时决议任务和收件箱通知的关闭操作与决议变更一并提交。",
      },
    },
    tools: [
      {
        covers: ["project_list", "project_create"],
        purpose: {
          zh: "允许智能体列出和创建协作项目",
          en: "Lets agents list and create collaboration projects",
        },
      },
      {
        covers: [
          "item_search",
          "item_get",
          "item_create",
          "item_update",
          "item_transition",
          "item_assign",
          "item_comment",
          "watch_item",
          "item_link",
        ],
        purpose: {
          zh: "允许智能体查询、创建、编辑、流转、指派、评论、关注与关联项目事项",
          en: "Lets agents search, inspect, create, update, transition, assign, comment on, watch, and link project items",
        },
      },
      {
        covers: ["artifact_attach"],
        purpose: {
          zh: "允许智能体将文件或链接产出物关联到项目事项",
          en: "Lets agents attach file or link artifacts to project items",
        },
      },
      {
        covers: ["decision_ask", "decision_list"],
        purpose: {
          zh: "允许智能体在事项推进受阻时发起人工决策请求并查询决策记录",
          en: "Lets agents request human decisions on blocked items and list existing decisions",
        },
      },
    ],
    silentTools: [
      {
        covers: ["project_list", "item_search", "item_get", "decision_list"],
        purpose: {
          zh: "查询成员有权访问的项目、事项和决议，便于智能体定位工作并查看进展，无需打断用户。",
          en: "Read accessible projects, work items, and decisions so the agent can find work and check its state without interrupting the person.",
        },
      },
      {
        value: "item_create",
        purpose: {
          zh: "在成员可写的项目中创建事项。初始状态可能按规则指派，指派给其他成员前会请求确认。",
          en: "Create work items in writable projects. The initial status may assign the item by default, with confirmation before assigning it to another member.",
        },
      },
      {
        value: "item_update",
        purpose: {
          zh: "在成员可写的项目中更新事项详情，让智能体在执行工作时同步维护进度。",
          en: "Update work item details in writable projects so the agent can record progress as work proceeds.",
        },
      },
      {
        value: "item_transition",
        purpose: {
          zh: "推进事项并应用目标状态的默认指派。直接流转涉及指派给其他成员时会请求确认；设有审批关卡时由项目指定人员确认流转及将要生效的指派。",
          en: "Advance work and apply the destination status's default assignment. Direct moves that assign another member ask for confirmation. Gated moves ask the designated confirmer to approve the move and any resulting assignment.",
        },
      },
      {
        value: "item_assign",
        purpose: {
          zh: "直接将事项指派给用户本人；指派给其他成员时会请求确认。",
          en: "Assign work to the person directly. Assignments to other members ask for confirmation.",
        },
      },
      {
        covers: ["item_comment", "item_link", "artifact_attach"],
        purpose: {
          zh: "在有权访问的事项中记录进展、关联关系和产出物链接，方便项目成员跟踪工作。",
          en: "Record progress, relationships, and artifact links on accessible items so project members can follow ongoing work.",
        },
      },
      {
        value: "watch_item",
        purpose: {
          zh: "更新当前成员自己的事项订阅，无需更改其他人的通知设置。",
          en: "Update the current person's own item subscription without changing anyone else's notifications.",
        },
      },
      {
        value: "decision_ask",
        purpose: {
          zh: "向符合条件的项目成员发送需要阻塞或不阻塞事项进展的决策请求，并在其收件箱中通知他们。",
          en: "Send blocking or nonblocking decision requests to eligible project members and notify them in their inboxes.",
        },
      },
    ],
    triggers: {
      emit: [
        {
          covers: [
            "item.created",
            "item.updated",
            "item.status_changed",
            "item.assigned",
            "item.unassigned",
            "item.commented",
            "item.closed",
          ],
          purpose: {
            zh: "在项目事项发生新建、编辑、状态流转、指派变更、评论或关闭时发出事件，驱动自动化流程",
            en: "Emits durable events when items are created, updated, transitioned, assigned, unassigned, commented on, or closed so automations can react",
          },
        },
        {
          covers: ["decision.answered", "gate.requested"],
          purpose: {
            zh: "在人工决策获得回复或状态流转触发审批确认时发出事件，驱动后续自动化",
            en: "Emits durable events when a human decision is answered or a workflow gate is requested so automations can continue",
          },
        },
      ],
    },
    inbox: {
      purpose: {
        zh: "向相关成员的个人收件箱推送决策请求、审批确认和事项变更提醒，并支持在收件箱内直接处理",
        en: "Posts decision requests, workflow gate approvals, and item notifications to members' personal inboxes with inline action buttons",
      },
    },
    agents: {
      read: true,
      purpose: {
        zh: "读取成员可用的智能体列表，以便为项目成员配置默认智能体和为事项指派执行智能体",
        en: "Reads which agents a member can use so projects can configure default agents and assign executing agents to items",
      },
    },
    conversations: {
      subjects: true,
      purpose: {
        zh: "读取与本项目事项关联的对话元数据，在事项详情与面板中展示和跳转关联对话",
        en: "Reads metadata of conversations linked to this plugin's project items so item views can display and open related conversations",
      },
    },
    people: {
      read: true,
      purpose: {
        zh: "读取组织成员的姓名与头像，用于展示项目成员、事项负责人、关注者与评论作者",
        en: "Reads organization members' names and avatars to display project members, item owners, watchers, and comment authors",
      },
      fields: [
        {
          value: "name",
          purpose: {
            zh: "显示项目成员、事项负责人、关注者与评论作者的姓名，并按姓名搜索要添加的成员",
            en: "Shows the names of project members, item owners, watchers and comment authors, and searches members to add by name",
          },
        },
        {
          value: "avatar",
          purpose: {
            zh: "在看板、事项详情与成员列表中显示成员头像",
            en: "Shows member avatars on boards, item details and member lists",
          },
        },
        {
          value: "active",
          purpose: {
            zh: "只允许把在职成员加入项目或设为确认人、默认负责人，并按姓名搜索在职成员",
            en: "Only adds active members to projects or as confirmers and default assignees, and searches active members by name",
          },
        },
      ],
    },
    hooks: [
      {
        value: "run.lifecycle",
        purpose: {
          zh: "监听与事项关联的智能体运行生命周期，实时更新事项上执行智能体的工作状态",
          en: "Observes agent run lifecycle events for item-linked conversations to keep each item's executing agent status up to date",
        },
      },
    ],
    client: {
      purpose: {
        zh: "在浏览器中加载项目看板、事项详情、对话侧栏与智能体事项列表的界面组件",
        en: "Loads the browser client bundle for the projects board, item detail views, conversation panels, and agent items section",
      },
    },
    ui: {
      components: [
        {
          value: PROJECTS,
          purpose: {
            zh: "在组织主导航中渲染项目列表、看板、事项表格、详情与项目设置页面",
            en: "Renders the primary Projects workspace page with boards, item tables, detail views, and project settings",
          },
        },
        {
          value: ITEM_PANEL,
          purpose: {
            zh: "在对话右侧面板展示当前对话所服务事项的完整详情、决策与产出物",
            en: "Displays the linked item's details, decisions, and artifacts in the conversation side panel",
          },
        },
        {
          value: ITEM_PROPERTIES,
          purpose: {
            zh: "在对话属性面板展示当前对话所服务事项的关键属性与状态",
            en: "Displays the linked item's key properties and status in the conversation properties panel",
          },
        },
        {
          value: AGENT_ITEMS,
          purpose: {
            zh: "在智能体详情页展示指派给该智能体的协作事项列表",
            en: "Displays collaboration items assigned to the agent on the agent detail page",
          },
        },
      ],
    },
  },
  migrations: {
    path: "../migrations",
    tables: [
      {
        covers: ["projects", "project_members"],
        purpose: {
          zh: "保存协作项目信息、编号序列及项目成员角色与默认智能体设置",
          en: "Stores collaboration projects, item numbering sequences, and project membership roles and default agents",
        },
      },
      {
        covers: ["workflows", "statuses", "item_types"],
        purpose: {
          zh: "保存各项目自定义的工作流、状态列、审批关卡及事项类型定义",
          en: "Stores per-project workflows, status columns, approval gates, and item type definitions",
        },
      },
      {
        covers: ["items", "item_links", "item_watchers"],
        purpose: {
          zh: "保存项目事项主数据、事项间依赖关联以及关注者订阅关系",
          en: "Stores project items, inter-item relationships, and item watcher subscriptions",
        },
      },
      {
        covers: ["comments", "activity", "artifacts", "decisions"],
        purpose: {
          zh: "保存事项评论、操作动态记录、关联产出物以及人工决策与收件箱投递记录",
          en: "Stores item comments, activity history, attached artifacts, and human decisions with their inbox delivery records",
        },
      },
      {
        value: "event_outbox",
        purpose: {
          zh: "早期迁移创建的事件发件箱表（后续迁移已移除，仅用于兼容既有库升级历史）",
          en: "Legacy event outbox table created by an early migration and dropped in a later migration for upgrade history compatibility",
        },
      },
    ],
  },
  setup(ctx) {
    registerTools(ctx);
    registerDecisionQueue(ctx);
    registerUiActions(ctx);
    registerQueries(ctx);
    registerLifecycle(ctx);
    ctx.provide(
      TRIGGER_SOURCE_EXTENSION_POINT,
      createTriggerSource(() => collabDb(ctx.db)),
    );
  },
});
