// @vitest-environment jsdom

import { Avatar, Select, TextLink } from "@capybara-hq/plugin-client";
import type { FakeHost } from "@capybara-hq/plugin-client/testing";
import { act, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectsPage } from "../../src/client/router.js";
import { agentOption } from "../../src/client/shared.js";
import extension from "../../src/client.js";
import type {
  ItemDetailResult,
  ProjectItemsResult,
  ProjectSettingsResult,
  ProjectsListResult,
} from "../../src/page/contract.js";
import {
  BEN,
  boardResult,
  buttonByText,
  card,
  click,
  detailResult,
  flush,
  lastProps,
  MIA,
  PROJECT,
  PROJECTS_LIST,
  render,
  STATUSES,
  TYPES,
  templateCount,
  text,
} from "./fixtures.js";
import { fireInput } from "./input.js";

const SLOT = "org.page";

const PRESET_AGENT = {
  id: "agent-eng",
  name: "[QA] engineer",
  avatar: { kind: "preset", id: "fox" },
} as const;

const ITEMS: ProjectItemsResult = {
  project: PROJECT,
  types: TYPES,
  rows: [],
  total: 0,
  page: 1,
  pageSize: 50,
  canEdit: true,
};

const SETTINGS: ProjectSettingsResult = {
  project: PROJECT,
  members: [
    { person: MIA, role: "owner", functionLabel: "product", defaultAgent: null, canSetAgent: true },
    { person: BEN, role: "member", functionLabel: "qa", defaultAgent: null, canSetAgent: false },
  ],
  types: [{ ...TYPES[0], statuses: STATUSES } as ProjectSettingsResult["types"][number]],
  canEdit: true,
};

const QUERIES = {
  "projects.list": () => PROJECTS_LIST,
  "project.board": () => boardResult(),
  "project.items": () => ITEMS,
  "item.detail": () => detailResult(),
  "item.activity": () => ({ entries: [], next: null }),
  "item.conversations": () => ({ conversations: [] }),
  "project.settings": () => SETTINGS,
};

type Call = { actionId: string; payload: unknown };

/** The first element of `type` in a rendered-to-be tree (the fake DetailPage draws no facts). */
function findElement(node: ReactNode, type: unknown): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = findElement(n, type);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return null;
  if (node.type === type) return node;
  return findElement(node.props.children as ReactNode, type);
}

type FactRow = { k: string; v: ReactNode };

/** The item page's facts rows, by key. */
function facts(): Record<string, ReactNode> {
  const el = lastProps.DetailPage?.facts as ReactElement<{ rows: FactRow[] }>;
  return Object.fromEntries(el.props.rows.map((r) => [r.k, r.v]));
}

let host: FakeHost | undefined;
afterEach(() => {
  host?.unmount();
  host = undefined;
});

function renderPage(
  params: Record<string, string>,
  opts: {
    onAction?: (c: Call) => { toast?: string; invalidate?: string[] };
    queries?: typeof QUERIES;
  } = {},
) {
  const calls: Call[] = [];
  host = render(createElement(ProjectsPage), {
    slot: SLOT,
    contribution: "projects",
    params,
    queries: opts.queries ?? QUERIES,
    onAction: async (actionId, input) => {
      const c = { actionId, payload: input?.payload };
      calls.push(c);
      return opts.onAction?.(c) ?? {};
    },
  });
  return { host, calls };
}

describe("collab client entry", () => {
  it("binds every manifest component to its slot", () => {
    expect(extension.name).toBe("collab");
    expect(
      Object.fromEntries(Object.entries(extension.components ?? {}).map(([k, c]) => [k, c.slot])),
    ).toEqual({
      projects: "org.page",
      "item-panel": "conversation.panel",
      "item-properties": "conversation.properties.section",
      "agent-items": "agent.detail.section",
    });
  });
});

describe("principal options", () => {
  it("an agent's preset avatar reaches the picker option", () => {
    expect(agentOption(PRESET_AGENT).avatar).toEqual({ kind: "preset", id: "fox" });
  });
});

describe("project pages router", () => {
  it("no params renders the projects as cards", async () => {
    renderPage({});
    await flush();
    expect(document.querySelector('[data-fake-design="ListPage"]')).not.toBeNull();
    const grid = document.querySelector('ul[aria-label="Projects"]');
    expect(grid?.querySelectorAll('[data-fake-design="ObjectCard"]')).toHaveLength(1);
    expect(host?.queryCalls("projects.list")).toBe(1);
  });

  it("exactly one template per route", async () => {
    const routes: Record<string, string>[] = [
      {},
      { project: "APP" },
      { project: "APP", view: "list" },
      { project: "APP", settings: "1" },
      { item: "APP-1" },
    ];
    for (const params of routes) {
      renderPage(params);
      // while loading and once loaded
      expect(templateCount(), JSON.stringify(params)).toBe(1);
      await flush();
      expect(templateCount(), JSON.stringify(params)).toBe(1);
      host?.unmount();
      host = undefined;
    }
  });

  it("a hidden project still renders one template, with the not-found state", async () => {
    renderPage(
      { project: "NOPE" },
      { queries: { ...QUERIES, "project.board": () => ({ notFound: true }) } as never },
    );
    await flush();
    expect(templateCount()).toBe(1);
    expect(lastProps.ListPage?.empty).toMatchObject({ text: "Not found, or you cannot see it." });
  });
});

describe("projects list", () => {
  const archivedRow = {
    ...PROJECTS_LIST.projects[0],
    id: "99999999-9999-4999-8999-999999999999",
    key: "OLD",
    name: "Old app",
    archived: true,
    awaitingMe: 0,
  } as ProjectsListResult["projects"][number];

  it("a card shows the key mark, role, what waits on me, progress, members and open counts", async () => {
    renderPage({});
    await flush();
    const props = lastProps.ObjectCard as Record<string, unknown>;
    expect(props).toMatchObject({
      avatar: { text: "APP" },
      title: "App",
      href: "?project=APP",
      description: "The app",
      chips: [{ label: "Owner" }, { label: "Awaiting me 1", tone: "warn" }],
      progress: { done: 2, total: 5 },
      // zero counts are left out
      meta: ["Task 3"],
    });
    expect(props.members).toEqual([
      { kind: "person", name: "Mia", avatar: null },
      { kind: "agent", name: "Mia's coder", avatar: null },
    ]);
    const header = lastProps.ListPage?.header as { actions: { icon?: string }[]; tabs?: unknown };
    expect(header.actions[0]?.icon).toBe("plus");
    expect(header.tabs).toBeUndefined();
  });

  it("archived projects wait in a closed section after the grid", async () => {
    const list: ProjectsListResult = {
      ...PROJECTS_LIST,
      projects: [...PROJECTS_LIST.projects, archivedRow],
    };
    renderPage({}, { queries: { ...QUERIES, "projects.list": () => list } });
    await flush();
    expect(text()).not.toContain("Old app");
    const toggle = document.querySelector('[data-fake-design="Disclosure"] button');
    expect(toggle?.textContent).toBe("Archived 1");
    await click(toggle as Element);
    expect(document.querySelector('ul[aria-label="Archived projects"]')?.textContent).toContain(
      "Old app",
    );
  });

  it("an owner archives from the card menu; restoring an archived one unarchives it", async () => {
    const list: ProjectsListResult = {
      ...PROJECTS_LIST,
      projects: [...PROJECTS_LIST.projects, archivedRow],
    };
    const { calls } = renderPage({}, { queries: { ...QUERIES, "projects.list": () => list } });
    await flush();
    await click(buttonByText("Archive"));
    await click(document.querySelector('[data-fake-design="Disclosure"] button') as Element);
    await click(buttonByText("Restore"));
    expect(calls).toEqual([
      { actionId: "settings.save", payload: { projectId: PROJECT.id, archived: true } },
      { actionId: "settings.save", payload: { projectId: archivedRow.id, archived: false } },
    ]);
  });

  it("the search narrows the cards", async () => {
    renderPage({});
    await flush();
    const header = lastProps.ListPage?.header as { search: { onChange(v: string): void } };
    await act(async () => header.search.onChange("nothing like it"));
    await flush();
    expect(text()).toContain("No matching projects");
  });
});

describe("board", () => {
  it("project param renders the board with gate columns locked", async () => {
    renderPage({ project: "APP" });
    await flush();
    const columns = lastProps.Board?.columns as { id: string; locked?: boolean; hint?: string }[];
    expect(columns.map((c) => [c.id, c.locked])).toEqual([
      ["open", false],
      ["ready", true],
      ["doing", false],
    ]);
    expect(columns[1]?.hint).toContain("confirmation");
    expect(document.querySelector(`[data-card="${card().id}"]`)?.textContent).toContain("APP-1");
  });

  it("drag to next column calls item.move and invalidates on success", async () => {
    const { host: h, calls } = renderPage(
      { project: "APP" },
      { onAction: () => ({ invalidate: ["project.board", "project.items"] }) },
    );
    await flush();
    const before = h.queryCalls("project.board");
    const onMove = lastProps.Board?.onMove as (id: string, to: string, i: number) => Promise<void>;
    await act(async () => {
      await expect(onMove(card().id, "doing", 0)).resolves.toBeUndefined();
    });
    expect(calls).toEqual([
      { actionId: "item.move", payload: { itemId: card().id, version: 4, to: "doing" } },
    ]);
    // the host refetches what the action names (the fake host applies it on request)
    h.invalidate(["project.board"]);
    await flush();
    expect(h.queryCalls("project.board")).toBe(before + 1);
  });

  it("a move answered with a toast (gate request, conflict) snaps the card back", async () => {
    renderPage({ project: "APP" }, { onAction: () => ({ toast: "Asked Mia to confirm" }) });
    await flush();
    const onMove = lastProps.Board?.onMove as (id: string, to: string, i: number) => Promise<void>;
    await act(async () => {
      await expect(onMove(card().id, "ready", 0)).rejects.toThrow("Asked Mia to confirm");
    });
  });

  it("a viewer who may not edit cannot move cards", async () => {
    renderPage(
      { project: "APP" },
      { queries: { ...QUERIES, "project.board": () => boardResult({ canEdit: false }) } },
    );
    await flush();
    const move = document.querySelector<HTMLButtonElement>(
      `button[aria-label="Move ${card().id} to doing"]`,
    );
    expect(move?.disabled).toBe(true);
  });

  it("opening a card goes to the item page", async () => {
    const { host: h } = renderPage({ project: "APP" });
    await flush();
    await click(document.querySelector(`[data-card="${card().id}"] button`) as Element);
    expect(h.navigations).toEqual([{ params: { item: "APP-1", project: null, view: null } }]);
  });

  it("the board takes the page's full width: every column, not one card-grid cell", async () => {
    renderPage({ project: "APP" });
    await flush();
    // the "cards" variant puts children in a grid of 280px tracks, so the board would be one cell
    expect(lastProps.ListPage?.variant).not.toBe("cards");
    const board = document.querySelector('[data-fake-design="Board"]');
    expect(
      [...(board?.querySelectorAll("section[data-column]") ?? [])].map((c) =>
        c.getAttribute("data-column"),
      ),
    ).toEqual(["open", "ready", "doing"]);
  });

  it("a card's agent with a preset avatar draws the preset, not its initial", async () => {
    renderPage(
      { project: "APP" },
      {
        queries: {
          ...QUERIES,
          "project.board": () => boardResult({ cards: [card({ agent: PRESET_AGENT })] }),
        },
      },
    );
    await flush();
    expect(lastProps.AvatarStack?.items).toEqual([
      { kind: "person", name: "Mia", avatar: null },
      { kind: "agent", name: PRESET_AGENT.name, avatar: { kind: "preset", id: "fox" } },
    ]);
  });

  it("a card shows its type, priority and the agent's run", async () => {
    renderPage(
      { project: "APP" },
      {
        queries: {
          ...QUERIES,
          "project.board": () => boardResult({ cards: [card({ type: "bug", priority: 1 })] }),
        },
      },
    );
    await flush();
    const body = document.querySelector(`[data-card="${card().id}"]`);
    expect(body?.textContent).toContain("Bug");
    expect(body?.textContent).toContain("Urgent");
    expect(body?.querySelector('[data-fake-design="StatusMark"]')?.textContent).toBe("Running");
    expect(lastProps.Badge).toBeDefined();
  });

  it("the head names the project with its key; the scope switches types with their counts", async () => {
    const { host: h } = renderPage({ project: "APP" });
    await flush();
    const page = lastProps.ListPage as {
      header: { title: string; count: string; actions: { label: string; icon?: string }[] };
      scope: {
        value: string;
        options: { value: string; count?: number }[];
        onChange(v: string): void;
      };
    };
    expect(page.header).toMatchObject({ title: "App", count: "APP" });
    expect(page.header.actions.map((a) => [a.label, a.icon])).toEqual([
      ["Project settings", undefined],
      ["New item", "plus"],
    ]);
    expect(page.scope.value).toBe("task");
    expect(page.scope.options).toEqual([
      { value: "task", label: "Task", count: 1 },
      { value: "bug", label: "Bug", count: 0 },
    ]);
    await act(async () => page.scope.onChange("bug"));
    expect(h.navigations).toEqual([{ params: { type: "bug" }, replace: true }]);
  });

  it("view=list renders the item table in the same frame", async () => {
    const { host: h } = renderPage({ project: "APP", view: "list" });
    await flush();
    expect(document.querySelector('table[aria-label="Items"]')).not.toBeNull();
    expect(h.queryCalls("project.board")).toBe(0);
  });

  it("the list's agent column draws a preset avatar as the preset", async () => {
    const items: ProjectItemsResult = {
      ...ITEMS,
      rows: [
        {
          ...detailResult().item,
          statusName: { zh: "待处理", en: "Open" },
          statusCategory: "todo",
          agent: PRESET_AGENT,
          awaitingMe: false,
        },
      ],
      total: 1,
    };
    renderPage(
      { project: "APP", view: "list" },
      { queries: { ...QUERIES, "project.items": () => items } },
    );
    await flush();
    const avatar = document.querySelector(
      `table [data-fake-design="Avatar"][data-name="${PRESET_AGENT.name}"]`,
    );
    expect(avatar?.getAttribute("data-drawn")).toBe("preset");
  });
});

describe("item page", () => {
  it("item param renders detail tabs", async () => {
    renderPage({ item: "APP-1" });
    await flush();
    expect(document.querySelector('[data-fake-design="DetailPage"]')).not.toBeNull();
    const tabs = (lastProps.DetailPage as { tabs: { items: { label: string }[] } }).tabs.items.map(
      (x) => x.label,
    );
    expect(tabs).toEqual(["Overview", "Activity", "Artifacts", "Decisions", "Conversations"]);
    expect(text()).toContain("Login with **OAuth**");
  });

  it("the executing agent's preset avatar is drawn as the preset", async () => {
    renderPage(
      { item: "APP-1" },
      {
        queries: {
          ...QUERIES,
          "item.detail": () => {
            const d = detailResult();
            return { ...d, item: { ...d.item, agent: PRESET_AGENT } };
          },
        },
      },
    );
    await flush();
    const avatar = findElement(facts().Agent, Avatar);
    expect(avatar?.props.value).toEqual({ kind: "preset", id: "fox" });
  });

  it("the tabs count what the item has; the facts link the parent and the work conversation", async () => {
    const detail = (): ItemDetailResult => {
      const d = detailResult();
      return {
        ...d,
        item: { ...d.item, agentConversationId: "conv-1" },
        parent: {
          id: "p",
          key: "APP-0",
          title: "Login",
          statusKey: "open",
          statusName: { zh: "待处理", en: "Open" },
          statusCategory: "todo",
        },
        childProgress: { done: 1, total: 2 },
        counts: { activity: 12, artifacts: 0, decisions: 1, conversations: null },
      };
    };
    renderPage({ item: "APP-1" }, { queries: { ...QUERIES, "item.detail": detail } });
    await flush();
    const tabs = (lastProps.DetailPage as { tabs: { items: { id: string; count?: number }[] } })
      .tabs.items;
    expect(Object.fromEntries(tabs.map((x) => [x.id, x.count]))).toEqual({
      overview: undefined,
      activity: 12,
      artifacts: undefined,
      decisions: 1,
      conversations: undefined,
    });
    const rows = facts();
    expect(findElement(rows.Parent, TextLink)?.props).toMatchObject({ href: "?item=APP-0" });
    expect(findElement(rows["Work conversation"], TextLink)?.props).toMatchObject({
      href: "/chat/conv-1",
    });
    expect(rows.Children).toBe("1/2 done");
    expect(Object.keys(rows)).not.toContain("Due");
    const header = lastProps.DetailPage?.header as { status: ReactElement<{ status: string }> };
    expect(header.status.props.status).toBe("queued");
  });

  it("the status select moves the item", async () => {
    const { calls } = renderPage({ item: "APP-1" });
    await flush();
    const select = findElement(facts().Status, Select);
    if (select === null) throw new Error("no status select");
    const onChange = select.props.onChange as (e: { target: { value: string } }) => void;
    await act(async () => onChange({ target: { value: "doing" } }));
    expect(calls).toEqual([
      { actionId: "item.move", payload: { itemId: card().id, version: 4, to: "doing" } },
    ]);
  });

  it("the follow action in the overflow menu subscribes to the current item", async () => {
    const { calls } = renderPage({ item: "APP-1" });
    await flush();
    const header = lastProps.DetailPage?.header as {
      actions: { label: string; menu?: { label: string; onSelect?: () => void }[] }[];
    };
    expect(header.actions.map((a) => a.label)).toEqual(["Edit", "More actions"]);
    const follow = header.actions[1]?.menu?.find((m) => m.label === "Follow");
    expect(follow).toBeDefined();
    await act(async () => follow?.onSelect?.());
    expect(calls).toEqual([
      { actionId: "item.watch", payload: { itemId: card().id, watching: true } },
    ]);
  });

  it("the decisions tab answers with the chosen option", async () => {
    const { calls } = renderPage({ item: "APP-1" });
    await flush();
    const tabs = lastProps.DetailPage?.tabs as { onChange(id: string): void };
    await act(async () => tabs.onChange("decisions"));
    await flush();
    expect(text()).toContain("Use OAuth or passwords?");
    await click(
      [...document.querySelectorAll("button")].find((b) => b.textContent === "OAuth") as Element,
    );
    expect(calls).toEqual([
      {
        actionId: "decision.answer",
        payload: { decisionId: "33333333-3333-4333-8333-333333333333", optionId: "oauth" },
      },
    ]);
  });
});

describe("settings", () => {
  it("project with settings=1 renders the settings page with its sections (General for owners)", async () => {
    renderPage({ project: "APP", settings: "1" });
    await flush();
    const nav = lastProps.SettingsPage?.nav as { items: { id: string }[] }[];
    expect(nav[0]?.items.map((i) => i.id)).toEqual([
      "general",
      "members",
      "types",
      "gates",
      "defaults",
    ]);
    expect(
      document.querySelector('table[aria-label="Members & functions"]')?.textContent,
    ).toContain("Ben");
  });

  it("saving General sends only what changed (a stale form never sends archived)", async () => {
    const { calls } = renderPage({ project: "APP", settings: "1", section: "general" });
    await flush();
    await fireInput(document.querySelector('input[aria-label="Name"]'), "Renamed");
    await click(buttonByText("Save"));
    await flush();
    expect(calls).toEqual([
      { actionId: "settings.save", payload: { projectId: PROJECT.id, name: "Renamed" } },
    ]);
  });

  it("an archived project shows the banner and leaves only the archive switch usable", async () => {
    const archived: ProjectSettingsResult = {
      ...SETTINGS,
      project: { ...PROJECT, archived: true },
    };
    renderPage(
      { project: "APP", settings: "1", section: "general" },
      { queries: { ...QUERIES, "project.settings": () => archived } },
    );
    await flush();
    expect(text()).toContain("This project is archived and read-only.");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Name"]')?.disabled).toBe(
      true,
    );
    host?.unmount();
    renderPage(
      { project: "APP", settings: "1", section: "gates" },
      { queries: { ...QUERIES, "project.settings": () => archived } },
    );
    await flush();
    expect(
      document.querySelector<HTMLSelectElement>('select[aria-label="Task Doing Confirmer"]')
        ?.disabled,
    ).toBe(true);
  });

  it("changing a gate saves the status's gate", async () => {
    const { calls } = renderPage({ project: "APP", settings: "1", section: "gates" });
    await flush();
    const select = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Task Doing Confirmer"]',
    );
    expect(select).not.toBeNull();
    await act(async () => {
      (select as HTMLSelectElement).value = "function:qa";
      select?.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(calls).toEqual([
      {
        actionId: "settings.save",
        payload: {
          projectId: PROJECT.id,
          statuses: [
            { type: "task", key: "doing", gate: { confirmer: "function", functionLabel: "qa" } },
          ],
        },
      },
    ]);
  });
});
