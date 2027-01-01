// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EmptyStateProps, SegmentedProps } from "@capybara-hq/plugin-client";
import { type FakeHost, renderWithFakeHost } from "@capybara-hq/plugin-client/testing";
import { act, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as graph from "../src/client/graph.js";
import { DELETE_CONFIRM } from "../src/client/i18n.js";
import { navigationTarget } from "../src/client/memory-controls.js";
import { MemoryPage } from "../src/client/page.js";
import extension from "../src/client.js";
import type { GraphNode, MemoryDetail, MemoryPageData } from "../src/page.js";

const SLOT = "org.page";
const ME = "acc-mia";
const BEN = "acc-ben";
const AGENT = "agent-1";

function node(id: string, path: string, recalls = 1): GraphNode {
  return {
    id,
    path,
    type: path.split("/")[0] as GraphNode["type"],
    description: `About ${path}`,
    recalls,
    lastRecalledAt: "2026-11-12T08:00:00.000Z",
    dir: path.slice(0, path.lastIndexOf("/")),
  };
}

const NODES = [
  node("m1", "user/coffee.md", 9),
  node("m2", "feedback/reply-in-chinese.md", 3),
  node("m3", "project/github/probe.md", 0),
];

function pageData(over: Partial<MemoryPageData> = {}): MemoryPageData {
  return {
    canAdmin: false,
    editable: true,
    agents: [{ id: AGENT, name: "Helper" }],
    selection: { agentId: AGENT, accountId: ME },
    nodes: NODES,
    edges: [{ from: "m1", to: "m2", kind: "link" }],
    total: NODES.length,
    truncated: false,
    cursor: null,
    ...over,
  };
}

const detailOf = (n: GraphNode): MemoryDetail => ({
  ...n,
  body: `Body of ${n.path}`,
  links: [{ path: "tea", targetId: null }],
  createdAt: "2026-11-01T08:00:00.000Z",
  createdIn: "conv-1",
  updatedAt: "2026-11-02T08:00:00.000Z",
});

type Call = { actionId: string; payload: Record<string, unknown> };

/** Richer design stand-ins than the fake host's: buttons that click, key-value rows that show. */
function installDesign(): void {
  const host = (globalThis as Record<string, unknown>).__CAPYBARA_CLIENT_HOST__ as {
    design: Record<string, unknown>;
  };
  host.design = {
    ...host.design,
    Button: (p: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
      type?: "button" | "submit";
      "aria-label"?: string;
    }) =>
      createElement(
        "button",
        {
          type: p.type ?? "button",
          onClick: p.onClick,
          disabled: p.disabled,
          "aria-label": p["aria-label"],
          "data-fake-design": "Button",
        },
        p.children,
      ),
    EmptyState: ({ text, hint }: EmptyStateProps) =>
      createElement("div", { "data-fake-design": "EmptyState" }, text, hint),
    Segmented: ({ options, value, onChange, label }: SegmentedProps) =>
      createElement(
        "div",
        { "aria-label": label, "data-fake-design": "Segmented" },
        options.map((option) =>
          createElement(
            "button",
            {
              type: "button",
              key: option.value,
              "aria-pressed": value === option.value,
              onClick: () => onChange(option.value),
            },
            option.label,
          ),
        ),
      ),
    KeyValue: ({ rows }: { rows: { k: ReactNode; v: ReactNode }[] }) =>
      createElement(
        "dl",
        null,
        rows.map((r, i) =>
          createElement(
            "div",
            { key: i },
            createElement("dt", null, r.k),
            createElement("dd", null, r.v),
          ),
        ),
      ),
  };
}

let host: FakeHost | undefined;
let calls: Call[];
let frames: number;

function render(opts: {
  data?: MemoryPageData;
  role?: "member" | "admin" | "guest";
  locale?: "zh" | "en";
  reducedMotion?: boolean;
  answer?: (c: Call) => { view?: { blocks: []; data: unknown }; toast?: string };
}) {
  const h = renderWithFakeHost(
    createElement(MemoryPage, { plugin: "memory", contribution: "overview", slot: SLOT }),
    {
      slot: SLOT,
      plugin: "memory",
      contribution: "overview",
      role: opts.role ?? "member",
      locale: opts.locale ?? "en",
      reducedMotion: opts.reducedMotion ?? true,
      view: { blocks: [], data: (opts.data ?? pageData()) as never },
      onAction: async (actionId, input) => {
        const c = { actionId, payload: (input?.payload ?? {}) as Record<string, unknown> };
        calls.push(c);
        return (opts.answer?.(c) ?? {}) as never;
      },
    },
  );
  installDesign();
  h.rerender();
  host = h;
  return h;
}

/** Lets pending action promises and their state updates run. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

const text = () => document.body.textContent ?? "";
const buttons = (label: string) =>
  [...document.querySelectorAll("button")].filter(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  );
/** The member select an admin gets (the fake host draws Select as a native select). */
const memberSelect = () => document.querySelector<HTMLSelectElement>('select[aria-label="Member"]');

const click = async (el: Element | undefined) => {
  if (el === undefined) throw new Error("nothing to click");
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
};
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".cx-memory-row")];
const toList = () => click(buttons("List")[0]);

const openAnswer = (c: Call) => {
  if (c.actionId === "open") {
    const n = NODES.find((x) => x.id === c.payload.memoryId) as GraphNode;
    return { view: { blocks: [] as [], data: { detail: detailOf(n) } } };
  }
  if (c.actionId === "delete") {
    return {
      view: { blocks: [] as [], data: pageData({ nodes: NODES.slice(1), total: 2 }) },
    };
  }
  return {};
};

beforeEach(() => {
  calls = [];
  frames = 0;
  localStorage.clear();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      new Proxy(
        {},
        {
          get: (_, key) =>
            key === "measureText" ? (value: string) => ({ width: value.length * 8 }) : () => {},
          set: () => true,
        },
      ) as unknown as CanvasRenderingContext2D,
  );
  vi.stubGlobal("requestAnimationFrame", () => {
    frames += 1;
    return frames;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  host?.unmount();
  host = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("enters the graph at the last memory when navigating backwards", () => {
  const order = [2, 5, 8];
  for (const key of ["ArrowLeft", "ArrowUp"]) {
    expect(navigationTarget(key, order, -1)).toBe(8);
    expect(navigationTarget(key, order, 2)).toBe(8);
    expect(navigationTarget(key, order, 8)).toBe(5);
  }
  expect(navigationTarget("ArrowRight", order, -1)).toBe(2);
});

describe("memory page", () => {
  it("is the org.page component of the client entry", () => {
    expect(extension.name).toBe("memory");
    expect(extension.components?.overview?.slot).toBe("org.page");
  });

  it("renders the memories: the count, the canvas and one list row per node", async () => {
    render({});
    expect(text()).toContain("3 memories");
    expect(document.querySelector("canvas.cx-memory-canvas")?.getAttribute("aria-label")).toContain(
      "3 memories",
    );
    expect(
      document.querySelector('[data-fake-design="Segmented"]')?.getAttribute("aria-label"),
    ).toBe("View");
    await toList();
    expect(buttons("List")[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(rows().map((r) => r.dataset.memoryId)).toEqual(["m2", "m3", "m1"]);
  });

  it.each(["en", "zh"] as const)(
    "keeps recall labels in compact list rows (%s)",
    async (locale) => {
      render({ locale });
      await click(buttons(locale === "en" ? "List" : "列表")[0]);
      const row = rows()[0];
      expect(row?.textContent).toContain(locale === "en" ? "Recalled" : "被想起");
      expect(row?.textContent).toContain(locale === "en" ? "Last recalled" : "最近想起");
      const css = readFileSync(join(import.meta.dirname, "../client/styles/memory.css"), "utf8");
      expect(css).toMatch(/\.cx-memory-list\s*\{[^}]*container-type: inline-size;/);
      expect(css).toMatch(/@container [^{]+\{\s*\.cx-memory-list-head\s*\{\s*display: none;/);
      expect(css).toMatch(/\.cx-memory-row\s*\{[^}]*min-height: var\(--cb-touch-hit, 44px\);/);
    },
  );

  it("moves focus from a memory row into details and back on close", async () => {
    render({ answer: openAnswer });
    await toList();
    const row = rows()[1];
    row?.focus();
    await click(row);
    expect(document.activeElement).toBe(document.querySelector(".cx-memory-panel"));
    const close = document.querySelector<HTMLButtonElement>(".cx-memory-panel-head button");
    close?.focus();
    await click(close ?? undefined);
    expect(document.activeElement).toBe(row);
  });

  it.each(["list to graph", "graph to list", "pointer to keyboard"])(
    "restores the current memory when closing details after switching from %s",
    async (transition) => {
      const memory = node("m2", "feedback/reply-in-chinese.md", 1000);
      render({ answer: openAnswer, data: pageData({ nodes: [memory], edges: [], total: 1 }) });
      if (transition === "list to graph") {
        await toList();
        await click(rows()[0]);
        await click(buttons("Graph")[0]);
      } else {
        const canvas = document.querySelector("canvas") as HTMLCanvasElement;
        if (transition === "pointer to keyboard") {
          vi.spyOn(graph, "hitTest").mockImplementation((sim) =>
            sim.nodes.findIndex((n) => n.id === "m2"),
          );
          await act(async () => {
            for (const type of ["pointerdown", "pointerup"]) {
              canvas.dispatchEvent(new PointerEvent(type, { pointerId: 1, bubbles: true }));
            }
          });
        } else {
          await act(async () => {
            canvas.focus();
            for (const key of ["Home", "Enter"]) {
              canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
            }
          });
          await toList();
        }
      }
      await flush();
      const close = buttons("Close")[0];
      expect(close).toBeDefined();
      await act(async () => close?.focus());
      await click(close);
      if (transition === "graph to list") {
        expect(document.activeElement).toBe(rows()[0]);
      } else {
        expect(document.activeElement).toBe(document.querySelector("canvas"));
        expect(document.querySelector(".cx-memory-live")?.textContent).toContain(memory.path);
      }
    },
  );

  it("refocuses an open detail panel when its row is activated again", async () => {
    render({ answer: openAnswer });
    await toList();
    const row = rows()[1];
    await click(row);
    row?.focus();
    await click(row);
    expect(document.activeElement).toBe(document.querySelector(".cx-memory-panel"));
  });

  it("returns to the original list row after following a related memory", async () => {
    render({
      answer: (c) => {
        const n = NODES.find((item) => item.id === c.payload.memoryId);
        if (!n) throw new Error("Unexpected memory");
        const detail = { ...detailOf(n), links: [{ path: "coffee", targetId: "m1" }] };
        return { view: { blocks: [] as [], data: { detail } } };
      },
    });
    await toList();
    const row = rows().find((r) => r.dataset.memoryId === "m2");
    await click(row);
    await click(document.querySelector<HTMLButtonElement>("button.cx-memory-link") ?? undefined);
    const panel = document.querySelector(".cx-memory-panel");
    expect(panel?.textContent).toContain("Body of user/coffee.md");
    expect(document.activeElement).toBe(panel);
    const close = document.querySelector<HTMLButtonElement>(".cx-memory-panel-head button");
    close?.focus();
    await click(close ?? undefined);
    expect(document.activeElement).toBe(row);
  });

  it("lowers the height floor only for the framed two-column graph", async () => {
    // jsdom has no layout. Check the media rule and match its selector against the real views.
    const css = readFileSync(join(import.meta.dirname, "../client/styles/memory.css"), "utf8");
    const rule = css.match(
      /@media \(width > 900px\)\s*\{\s*([^{}]+)\{\s*min-height: clamp\(344px, 100dvh \+ 16px, 368px\);/,
    );
    const selector = rule?.[1]?.trim();
    if (!selector) throw new Error("Missing two-column graph minimum height");
    expect(css).toMatch(/\.cx-memory-page\[data-cb-fill-body="true"\]\s*\{\s*min-height: 520px;/);
    expect(css).toMatch(/\.cx-memory-panel-body\s*\{[^{}]*overflow: auto;/);

    render({});
    await flush();
    const matches = () => document.querySelector(".cx-memory-page")?.matches(selector);
    expect(matches()).toBe(true);
    await click(buttons("Full screen")[0]);
    expect(matches()).toBe(false);
    await click(buttons("Exit full screen")[0]);
    expect(matches()).toBe(true);
    await toList();
    expect(matches()).toBe(false);
  });

  it("wraps memory facts including the source conversation inside narrow detail panels", async () => {
    render({ answer: openAnswer });
    await toList();
    await click(rows()[2]);
    const values = document.querySelectorAll(".cx-memory-panel-body dd");
    expect(values).toHaveLength(5);
    for (const value of values) expect(value.querySelector(".cx-memory-fact")).toBeTruthy();
    expect(values[4]?.querySelector("a")?.getAttribute("href")).toBe("/chat/conv-1");
    const css = readFileSync(join(import.meta.dirname, "../client/styles/memory.css"), "utf8");
    expect(css).toMatch(/\.cx-memory-fact\s*\{[^{}]*white-space: normal;/);
    expect(css).toMatch(/\.cx-memory-fact\s*\{[^{}]*overflow-wrap: anywhere;/);
  });

  it("adds the named detail region to the tab order only while it overflows", async () => {
    render({ answer: openAnswer });
    await toList();
    const resize = new Map<Element, () => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private notify: () => void) {}
        observe(element: Element) {
          resize.set(element, this.notify);
        }
        disconnect() {
          resize.clear();
        }
      },
    );
    await click(rows()[2]);
    const region = document.querySelector<HTMLElement>(".cx-memory-panel-body");
    if (!region) throw new Error("Missing memory detail region");
    expect(region.getAttribute("aria-label")).toBe("Memory details");
    expect(region.tabIndex).toBe(-1);
    Object.defineProperty(region, "clientHeight", { value: 240 });
    Object.defineProperty(region, "scrollHeight", { value: 800, configurable: true });
    const content = region.querySelector(".cx-memory-markdown");
    if (!content) throw new Error("Missing memory content");
    await act(async () => resize.get(content)?.());
    expect(region.tabIndex).toBe(0);
    region.focus();
    expect(document.activeElement).toBe(region);
    Object.defineProperty(region, "scrollHeight", { value: 240 });
    await act(async () => resize.get(region)?.());
    expect(region.tabIndex).toBe(-1);
    await click(buttons("Edit")[0]);
    expect(resize.has(content)).toBe(false);
    expect([...resize.keys()]).toContain(region.querySelector("form"));
    await click(buttons("Close")[0]);
    expect(resize.size).toBe(0);
  });

  it("requests leftover space only while the populated view is inside the host frame", async () => {
    render({});
    await flush();
    const page = () => document.querySelector<HTMLElement>(".cx-memory-page");
    expect(page()?.dataset.fullscreen).toBe("false");
    expect(page()?.dataset.cbFillBody).toBe("true");
    await click(buttons("Full screen")[0]);
    expect(page()?.dataset.fullscreen).toBe("true");
    expect(page()?.dataset.cbFillBody).toBeUndefined();
    expect(buttons("Exit full screen")).toHaveLength(1);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    await flush();
    expect(page()?.dataset.fullscreen).toBe("false");
    expect(page()?.dataset.cbFillBody).toBe("true");
    expect(buttons("Full screen")).toHaveLength(1);
  });

  it("in fullscreen, Escape on the canvas closes the open panel first; the next one leaves", async () => {
    render({ answer: openAnswer });
    await flush();
    const page = () => document.querySelector<HTMLElement>(".cx-memory-page");
    await click(buttons("Full screen")[0]);
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    const key = async (k: string) => {
      await act(async () => {
        canvas.focus();
        canvas.dispatchEvent(
          new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }),
        );
      });
      await flush();
    };
    await key("ArrowRight");
    await key("Enter");
    expect(document.querySelector(".cx-memory-panel")).not.toBeNull();
    await key("Escape");
    expect(document.querySelector(".cx-memory-panel")).toBeNull();
    expect(page()?.dataset.fullscreen).toBe("true");
    await key("Escape");
    expect(page()?.dataset.fullscreen).toBe("false");
  });

  it("in fullscreen, an Escape another layer already consumed does not leave", async () => {
    render({});
    await flush();
    const page = () => document.querySelector<HTMLElement>(".cx-memory-page");
    await click(buttons("Full screen")[0]);
    // a dismissable layer (a dropdown, a dialog) takes the key in the capture phase
    const consume = (e: KeyboardEvent) => e.preventDefault();
    document.addEventListener("keydown", consume, true);
    try {
      await act(async () => {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await flush();
      expect(page()?.dataset.fullscreen).toBe("true");
    } finally {
      document.removeEventListener("keydown", consume, true);
    }
  });

  it("fetches the rest with `more` until the cursor is null and merges by id", async () => {
    const extra = node("m4", "reference/docs.md");
    render({
      data: pageData({ nodes: NODES.slice(0, 2), total: 4, truncated: true, cursor: "feedback/x" }),
      answer: (c) => {
        if (c.actionId !== "more") return {};
        const data =
          c.payload.cursor === "feedback/x"
            ? { nodes: [NODES[1], NODES[2]], edges: [], truncated: true, cursor: "project/z" }
            : { nodes: [extra], edges: [], truncated: false, cursor: null };
        return { view: { blocks: [], data } };
      },
    });
    await flush();
    expect(calls.map((c) => [c.actionId, c.payload.cursor])).toEqual([
      ["more", "feedback/x"],
      ["more", "project/z"],
    ]);
    expect(calls[0]?.payload).toMatchObject({ agentId: AGENT, accountId: ME });
    expect(text()).toContain("4 memories");
    await toList();
    expect(rows()).toHaveLength(4);
  });

  it("opens a memory from the list and from the keyboard on the canvas; the page stays", async () => {
    render({ answer: openAnswer });
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    await act(async () => {
      canvas.focus();
      canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.querySelector(".cx-memory-live")?.textContent).toContain(
      "feedback/reply-in-chinese.md",
    );
    await act(async () => {
      canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush();
    expect(calls.at(-1)).toEqual({
      actionId: "open",
      payload: { agentId: AGENT, accountId: ME, memoryId: "m2" },
    });
    expect(text()).toContain("Body of feedback/reply-in-chinese.md");

    await toList();
    await click(rows().find((r) => r.dataset.memoryId === "m3"));
    expect(calls.at(-1)?.payload.memoryId).toBe("m3");
    expect(text()).toContain("Body of project/github/probe.md");
    // the open answer did not replace the page's nodes
    expect(rows()).toHaveLength(3);
  });

  it("asks before deleting, with the spec's confirmation copy, then shows the new page", async () => {
    render({ answer: openAnswer });
    await toList();
    await click(rows()[2]);
    expect(buttons("Edit")).toHaveLength(1);
    await click(buttons("Delete")[0]);
    expect(text()).toContain(DELETE_CONFIRM.en);
    expect(calls.some((c) => c.actionId === "delete")).toBe(false);
    await click(buttons("Delete").at(-1));
    expect(calls.at(-1)).toEqual({
      actionId: "delete",
      payload: { agentId: AGENT, accountId: ME, memoryId: "m1" },
    });
    expect(rows()).toHaveLength(2);
    expect(document.querySelector(".cx-memory-panel")).toBeNull();
  });

  it("says it in Chinese, with 智能体 and the verbatim zh confirmation", async () => {
    render({ locale: "zh", answer: openAnswer });
    expect(text()).toContain("智能体");
    expect(text()).not.toMatch(/agent/i);
    await click(buttons("列表")[0]);
    await click(rows()[0]);
    await click(buttons("删除")[0]);
    expect(text()).toContain(
      "已删除的记忆不会再出现在新的索引里，但之前对话中已出现的内容仍保留在那些对话的记录中。",
    );
  });

  it("an admin viewing another member gets the member select, delete, and no edit", async () => {
    render({
      role: "admin",
      data: pageData({
        canAdmin: true,
        editable: false,
        members: [
          { id: ME, name: "Mia" },
          { id: BEN, name: "Ben" },
        ],
        selection: { agentId: AGENT, accountId: BEN },
      }),
      answer: openAnswer,
    });
    expect(memberSelect()?.value).toBe(BEN);
    expect(text()).toContain("You are viewing Ben's memories");
    await toList();
    await click(rows()[0]);
    expect(calls.at(-1)?.payload).toMatchObject({ accountId: BEN, agentId: AGENT });
    expect(document.querySelector(".cx-memory-panel-body dd a")).toBeNull();
    expect(text()).toContain("conv-1");
    expect(buttons("Edit")).toHaveLength(0);
    expect(buttons("Delete")).toHaveLength(1);
  });

  it("a member gets no member select", () => {
    render({});
    expect(memberSelect()).toBeNull();
  });

  it("an admin switching members calls `select` with the account and adopts the answer", async () => {
    const benPage = pageData({
      canAdmin: true,
      editable: false,
      members: [
        { id: ME, name: "Mia" },
        { id: BEN, name: "Ben" },
      ],
      selection: { agentId: AGENT, accountId: BEN },
      nodes: [node("b1", "user/ben.md")],
      total: 1,
    });
    render({
      role: "admin",
      data: pageData({
        canAdmin: true,
        members: [
          { id: ME, name: "Mia" },
          { id: BEN, name: "Ben" },
        ],
      }),
      answer: (c) => (c.actionId === "select" ? { view: { blocks: [], data: benPage } } : {}),
    });
    const select = memberSelect() as HTMLSelectElement;
    await act(async () => {
      select.value = BEN;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(calls.at(-1)).toEqual({ actionId: "select", payload: { accountId: BEN } });
    expect(text()).toContain("1 memory");
  });

  it("search results highlight hits without replacing the page", async () => {
    render({
      answer: (c) =>
        c.actionId === "search"
          ? {
              view: {
                blocks: [],
                data: {
                  hits: [
                    { id: "m1", path: "user/coffee.md", description: "d", snippet: "espresso" },
                  ],
                },
              },
            }
          : {},
    });
    const input = document.querySelector('input[type="search"]') as HTMLInputElement;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      set?.call(input, "coffee");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.form?.requestSubmit();
    });
    await flush();
    expect(calls.at(-1)).toEqual({
      actionId: "search",
      payload: { agentId: AGENT, accountId: ME, query: "coffee" },
    });
    expect(text()).toContain("espresso");
    await toList();
    expect(rows().map((r) => r.dataset.memoryId)).toEqual(["m1"]);
    expect(document.querySelector(".cx-memory-list")?.hasAttribute("inert")).toBe(true);
    await click(buttons("Clear search")[0]);
    expect(document.querySelector(".cx-memory-list")?.hasAttribute("inert")).toBe(false);
    expect(text()).toContain("3 memories");
  });

  it("returns focus to search when results make the detail opener inert", async () => {
    render({
      answer: (c) =>
        c.actionId === "search"
          ? { view: { blocks: [], data: { hits: [{ ...NODES[0], snippet: "espresso" }] } } }
          : openAnswer(c),
    });
    await toList();
    await click(rows().find((row) => row.dataset.memoryId === NODES[0]?.id));
    await flush();
    const input = document.querySelector('input[type="search"]') as HTMLInputElement;
    await act(async () => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        input,
        "coffee",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.form?.requestSubmit());
    await flush();
    expect(rows()[0]?.closest("[inert]")).toBeTruthy();
    const close = buttons("Close")[0];
    await act(async () => close?.focus());
    expect(document.activeElement === close).toBe(true);
    await click(close);
    expect(document.activeElement === input).toBe(true);
  });

  it("keeps search results above an inert graph and reveals the selected hit", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(356);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(216);
    const draws = vi.spyOn(graph, "draw");
    let finishOpen: () => void = () => {
      throw new Error("No pending open");
    };
    render({
      answer: (c) =>
        c.actionId === "search"
          ? { view: { blocks: [], data: { hits: [{ ...NODES[0], snippet: "espresso" }] } } }
          : (new Promise((resolve) => {
              finishOpen = () => resolve(openAnswer(c));
            }) as never),
    });
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    const input = document.querySelector('input[type="search"]') as HTMLInputElement;
    const search = async () => {
      await act(async () => {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          "coffee",
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input.form?.requestSubmit());
      await flush();
      expect(canvas.parentElement?.hasAttribute("inert")).toBe(true);
      expect(buttons("Legend")).toHaveLength(0);
      expect(document.querySelector(".cx-memory-hit")).not.toBeNull();
    };
    await click(buttons("Legend")[0]);
    await search();
    await act(async () => {
      const hit = document.querySelector<HTMLButtonElement>(".cx-memory-hit");
      hit?.focus();
      hit?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(input);
    expect(canvas.parentElement?.hasAttribute("inert")).toBe(false);
    expect(buttons("Legend")[0]?.getAttribute("aria-expanded")).toBe("false");
    const initial = draws.mock.calls.at(-1)?.[2];
    await act(async () => {
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -4000, clientX: 0, clientY: 0 }));
    });
    expect(draws.mock.calls.at(-1)?.[2]).not.toEqual(initial);
    await search();
    const hit = document.querySelector<HTMLButtonElement>(".cx-memory-hit");
    hit?.focus();
    expect(document.activeElement).toBe(hit);
    // jsdom needs the click that a keyboard-activated native button dispatches.
    await click(hit ?? undefined);
    const panel = document.querySelector(".cx-memory-panel");
    expect(panel?.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(panel);
    await act(async () => finishOpen());
    await flush();
    expect(document.activeElement).toBe(panel);
    expect(document.querySelector(".cx-memory-hits")).toBeNull();
    expect(input.value).toBe("");
    expect(document.querySelector("canvas")).toBe(canvas);
    expect(canvas.parentElement?.hasAttribute("inert")).toBe(false);
    expect(buttons("Legend")).toHaveLength(1);
    expect(draws.mock.calls.at(-1)?.[2]).toEqual(initial);
    expect(draws.mock.calls.at(-1)?.[4].selectedId).toBe("m1");
    expect(text()).toContain("Body of user/coffee.md");
    await click(buttons("Close")[0]);
    expect(document.activeElement).toBe(input);
  });

  it("only the latest search, for the current selection, sets the results", async () => {
    const pending: { query: unknown; resolve: (v: unknown) => void }[] = [];
    const hitsFor = (snippet: string) => ({
      view: {
        blocks: [] as [],
        data: { hits: [{ id: "m1", path: "user/coffee.md", description: "d", snippet }] },
      },
    });
    const benPage = pageData({
      canAdmin: true,
      editable: false,
      members: [
        { id: ME, name: "Mia" },
        { id: BEN, name: "Ben" },
      ],
      selection: { agentId: AGENT, accountId: BEN },
      nodes: [node("b1", "user/ben.md")],
      total: 1,
    });
    render({
      role: "admin",
      data: pageData({
        canAdmin: true,
        members: [
          { id: ME, name: "Mia" },
          { id: BEN, name: "Ben" },
        ],
      }),
      answer: ((c: Call) => {
        if (c.actionId === "select") return { view: { blocks: [], data: benPage } };
        if (c.actionId !== "search") return {};
        return new Promise((resolve) => pending.push({ query: c.payload.query, resolve }));
      }) as never,
    });
    const input = document.querySelector('input[type="search"]') as HTMLInputElement;
    const searchFor = async (q: string) => {
      await act(async () => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        set?.call(input, q);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        input.form?.requestSubmit();
      });
    };
    await searchFor("coffee");
    await searchFor("tea");
    expect(pending.map((p) => p.query)).toEqual(["coffee", "tea"]);
    // the newer answer arrives first; the older one must not replace it
    await act(async () => pending[1]?.resolve(hitsFor("tea-snippet")));
    await flush();
    await act(async () => pending[0]?.resolve(hitsFor("coffee-snippet")));
    await flush();
    expect(text()).toContain("tea-snippet");
    expect(text()).not.toContain("coffee-snippet");

    // a search still running when the selection changes is dropped
    await searchFor("latte");
    const select = memberSelect() as HTMLSelectElement;
    await act(async () => {
      select.value = BEN;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(text()).toContain("1 memory");
    await act(async () => pending[2]?.resolve(hitsFor("latte-snippet")));
    await flush();
    expect(text()).not.toContain("latte-snippet");
  });

  it("animates with motion, and stops under reduced motion (the layout settles once)", () => {
    render({ reducedMotion: true });
    expect(frames).toBe(0);
    host?.unmount();
    render({ reducedMotion: false });
    expect(frames).toBeGreaterThan(0);
  });

  it("shows the empty state when the member has no memories yet", () => {
    render({
      data: pageData({
        agents: [],
        selection: { agentId: null, accountId: ME },
        nodes: [],
        edges: [],
        total: 0,
      }),
    });
    expect(document.querySelector('[data-fake-design="EmptyState"]')?.textContent).toContain(
      "No memories yet",
    );
    expect(document.querySelector("canvas")).toBeNull();
  });

  it("a selection with no memories keeps the toolbar thin: no search, no view toggle, a compact page", () => {
    render({ data: pageData({ nodes: [], edges: [], total: 0 }) });
    expect(document.querySelector('[data-fake-design="EmptyState"]')?.textContent).toContain(
      "No memories yet",
    );
    expect(document.querySelector(".cx-memory-search")).toBeNull();
    expect(buttons("Full screen")).toHaveLength(1);
    expect(document.querySelector('[data-fake-design="Segmented"]')).toBeNull();
    expect(document.querySelector(".cx-memory-page")?.getAttribute("data-empty")).toBe("true");
    expect(document.querySelector(".cx-memory-page")?.hasAttribute("data-cb-fill-body")).toBe(
      false,
    );
  });

  it("keeps the graph and selection stable when opening controls and zooming on touch", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(340);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(216);
    const draws = vi.spyOn(graph, "draw");
    render({ answer: openAnswer });
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    await act(async () => {
      canvas.focus();
      for (const key of ["Home", "Enter"]) {
        canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
    });
    await flush();
    const position = () => {
      const last = draws.mock.calls.at(-1);
      if (!last) throw new Error("No graph");
      const [, sim, camera, , state] = last;
      expect(state.selectedId).toBe("m2");
      const selected = sim.nodes.find((n) => n.id === state.selectedId);
      if (!selected) throw new Error("No selection");
      return {
        x: selected.x * camera.k + camera.x,
        y: selected.y * camera.k + camera.y,
        k: camera.k,
      };
    };
    const before = position();
    const toggle = buttons("Legend")[0];
    expect(canvas.parentElement?.dataset.controls).toBe(before.y < 108 ? "bottom" : "top");
    await click(toggle);
    expect(text()).toContain("Last recalled");
    expect(position()).toEqual(before);
    expect(document.querySelector("canvas")).toBe(canvas);
    expect(canvas.height).toBe(216);
    await click(buttons("Zoom in")[0]);
    expect(position().k).toBeGreaterThan(before.k);
    expect(position().x).toBeCloseTo(before.x);
    expect(position().y).toBeCloseTo(before.y);
    await click(buttons("Zoom out")[0]);
    expect(position().k).toBeCloseTo(before.k);
    await click(buttons("Fit to view")[0]);
    expect(position()).toEqual(before);
    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }),
      );
      canvas.dispatchEvent(
        new PointerEvent("pointercancel", { pointerType: "touch", bubbles: true }),
      );
    });
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(position()).toEqual(before);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["zh", "图例与缩放", "适配视图"],
    ["en", "Legend and zoom", "Fit to view"],
  ] as const)("keeps the %s disclosure name on a narrow graph", async (locale, label, fit) => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(144);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(216);
    render({ locale });
    const stage = document.querySelector<HTMLElement>(".cx-memory-stage");
    expect(stage?.dataset.compact).toBe("true");
    expect(stage?.querySelector(".cx-memory-controls-icon")?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    await click(buttons(label)[0]);
    expect(buttons(fit)).toHaveLength(1);
  });

  it("reserves scrolling for a short legend strip on either edge", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(286);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(216);
    const strip = vi.spyOn(graph, "controlStrip").mockReturnValue({ edge: "top", space: 72 });
    render({});
    const stage = document.querySelector(".cx-memory-stage");
    expect(stage?.hasAttribute("data-short-strip")).toBe(true);
    strip.mockReturnValue({ edge: "bottom", space: 72 });
    await click(buttons("Zoom in")[0]);
    expect(stage?.hasAttribute("data-short-strip")).toBe(true);
    strip.mockReturnValue({ edge: "bottom", space: 150 });
    await click(buttons("Zoom out")[0]);
    expect(stage?.hasAttribute("data-short-strip")).toBe(false);
  });

  it("keeps keyboard focus when zoom leaves only the closed legend visible", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(340);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(216);
    const strip = vi.spyOn(graph, "controlStrip").mockReturnValue({ edge: "left", space: 280 });
    render({});
    const zoom = buttons("Zoom in")[0];
    zoom?.focus();
    expect(document.activeElement).toBe(zoom);
    strip.mockReturnValue({ edge: "left", space: 279 });
    await click(zoom);
    expect(document.activeElement).toBe(buttons("Legend and zoom")[0]);
  });

  it("restores controls with keyboard fit after a selection fills the stage", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(340);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(216);
    const draws = vi.spyOn(graph, "draw");
    const memory = node("m2", "feedback/reply-in-chinese.md", 1000);
    render({ answer: openAnswer, data: pageData({ nodes: [memory], edges: [], total: 1 }) });
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    await act(async () => {
      canvas.focus();
      for (const key of ["Home", "Enter"]) {
        canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
    });
    const last = draws.mock.calls.at(-1);
    if (!last) throw new Error("Missing canvas");
    const [, sim, cam] = last;
    const selected = sim.nodes.find((n) => n.id === "m2");
    if (!selected) throw new Error("Missing memory");
    // Pin zoom to the center of the stage with the selected memory under it.
    selected.x = (170 - cam.x) / cam.k;
    selected.y = (108 - cam.y) / cam.k;
    await click(buttons("Legend")[0]);
    await act(async () => {
      buttons("Zoom in")[0]?.focus();
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -4000, clientX: 170, clientY: 108 }));
    });
    expect(canvas.parentElement?.dataset.controls).toBe("hidden");
    expect(document.activeElement).toBe(canvas);
    await act(async () => {
      canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true }));
    });
    expect(canvas.parentElement?.dataset.controls).not.toBe("hidden");
    expect(draws.mock.calls.at(-1)?.[4].selectedId).toBe("m2");
    expect(buttons("Legend")[0]?.getAttribute("aria-expanded")).toBe("false");
  });

  it("pinches around the moving midpoint without interpreting either release as a tap", async () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(340);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(216);
    const draws = vi.spyOn(graph, "draw");
    render({});
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    const touch = (type: string, pointerId: number, clientX: number) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          pointerType: "touch",
          pointerId,
          clientX,
          clientY: 100,
          bubbles: true,
        }),
      );
    const camera = () => draws.mock.calls.at(-1)?.[2] as graph.Camera;
    const before = camera();
    await act(async () => {
      touch("pointerdown", 1, 100);
      touch("pointerdown", 2, 200);
      touch("pointermove", 2, 250);
      touch("pointerup", 2, 250);
      touch("pointermove", 1, 10);
      touch("pointercancel", 1, 10);
    });
    expect(camera().k).toBeCloseTo(before.k * 1.5);
    expect(graph.toWorld(camera(), 175, 100).x).toBeCloseTo(graph.toWorld(before, 150, 100).x);
    expect(calls).toEqual([]);
  });

  it("keeps graph navigation active and restores it after closing details by keyboard", async () => {
    render({ answer: openAnswer });
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    await act(async () => {
      canvas.focus();
      for (const key of ["Home", "Enter"]) {
        canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
    });
    await flush();
    expect(document.activeElement).toBe(canvas);
    const close = buttons("Close")[0];
    await act(async () => close?.focus());
    await click(close);
    expect(document.activeElement).toBe(canvas);
    expect(document.querySelector(".cx-memory-live")?.textContent).toContain(
      "feedback/reply-in-chinese.md",
    );
    await act(async () => {
      canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.querySelector(".cx-memory-live")?.textContent).toContain(
      "project/github/probe.md",
    );
  });

  it("returns focus to the disclosure on Escape without leaving fullscreen or closing the memory", async () => {
    render({ answer: openAnswer, locale: "zh" });
    await click(buttons("全屏")[0]);
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    await act(async () => {
      for (const key of ["Home", "Enter"]) {
        canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
    });
    const toggle = buttons("图例")[0];
    await click(toggle);
    await act(async () => {
      const zoom = buttons("放大")[0];
      zoom?.focus();
      zoom?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(toggle);
    expect(buttons("放大")).toHaveLength(1);
    expect(document.querySelector(".cx-memory-legend")).toBeNull();
    expect(buttons("退出全屏")).toHaveLength(1);
    expect(document.querySelector(".cx-memory-panel")).not.toBeNull();
    await click(toggle);
    await act(async () => canvas.focus());
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(canvas);
  });

  it("offers full screen, and fit only while a graph is drawn", async () => {
    render({});
    expect(buttons("Full screen")).toHaveLength(1);
    expect(buttons("Fit to view")).toHaveLength(1);
    const zoom = buttons("Zoom in")[0];
    await click(zoom);
    expect(document.querySelector(".cx-memory-legend")).toBeNull();
    await click(buttons("Legend")[0]);
    expect(buttons("Zoom in")[0]).toBe(zoom);
    expect(document.querySelector(".cx-memory-legend")?.id).toBe(
      buttons("Legend")[0]?.getAttribute("aria-controls"),
    );
    expect(buttons("Fit to view")).toHaveLength(1);
    await toList();
    expect(buttons("Legend")).toHaveLength(0);
    host?.unmount();
    render({ data: pageData({ nodes: [], edges: [], total: 0 }) });
    expect(buttons("Full screen")).toHaveLength(1);
    expect(buttons("Fit to view")).toHaveLength(0);
  });

  it("shows the no-access state to a guest", () => {
    render({ role: "guest" });
    expect(text()).toContain("Only org members can see memories.");
  });
});
