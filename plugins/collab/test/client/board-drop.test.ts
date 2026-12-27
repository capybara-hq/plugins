import { describe, expect, it } from "vitest";
import { cardColumnId, resolveBoardDrop } from "../../src/client/board-drop.js";
import type { BoardColumn, StatusInfo } from "../../src/page/contract.js";

const CATEGORY_COLUMNS: BoardColumn[] = [
  {
    key: "open",
    name: { zh: "待处理", en: "Open" },
    category: "backlog",
    categories: ["backlog", "todo"],
    next: [],
    gate: null,
    defaultAssignment: null,
    locked: false,
  },
  {
    key: "in_progress",
    name: { zh: "进行中", en: "In progress" },
    category: "in_progress",
    categories: ["in_progress"],
    next: [],
    gate: null,
    defaultAssignment: null,
    locked: false,
  },
  {
    key: "review",
    name: { zh: "评审中", en: "Review" },
    category: "review",
    categories: ["review"],
    next: [],
    gate: null,
    defaultAssignment: null,
    locked: false,
  },
  {
    key: "closed",
    name: { zh: "已结束", en: "Closed" },
    category: "done",
    categories: ["done", "canceled"],
    next: [],
    gate: null,
    defaultAssignment: null,
    locked: false,
  },
];

function st(
  key: string,
  category: StatusInfo["category"],
  next: string[],
  gate: StatusInfo["gate"] = null,
): StatusInfo {
  return {
    key,
    name: { zh: key, en: key },
    category,
    next,
    gate,
    defaultAssignment: null,
  };
}

const WORKFLOWS = {
  requirement: [
    st("backlog", "backlog", ["drafting", "canceled"]),
    st("drafting", "in_progress", ["review", "backlog", "canceled"]),
    st("review", "review", ["ready", "drafting", "canceled"]),
    st("ready", "todo", ["in_progress", "drafting", "canceled"], { confirmer: "owner" }),
    st("in_progress", "in_progress", ["acceptance", "ready", "canceled"]),
    st("acceptance", "review", ["done", "in_progress", "canceled"]),
    st("done", "done", ["in_progress"], { confirmer: "requester" }),
    st("canceled", "canceled", ["backlog"]),
  ],
  task: [
    st("todo", "todo", ["in_progress", "canceled"]),
    st("in_progress", "in_progress", ["testing", "todo", "canceled"]),
    st("testing", "review", ["done", "in_progress", "canceled"]),
    st("done", "done", ["in_progress"]),
    st("canceled", "canceled", ["todo"]),
  ],
  bug: [
    st("open", "todo", ["fixing", "wont_fix"]),
    st("fixing", "in_progress", ["verifying", "open", "wont_fix"]),
    st("verifying", "review", ["closed", "fixing"]),
    st("closed", "done", ["open"]),
    st("wont_fix", "canceled", ["open"]),
  ],
  free: [
    st("triage", "todo", []),
    st("icebox", "backlog", []),
    st("wont", "canceled", []),
    st("shipped", "done", []),
  ],
} satisfies Record<string, StatusInfo[]>;

const CATEGORY_BOARD = {
  type: null,
  columns: CATEGORY_COLUMNS,
  workflows: WORKFLOWS,
};

describe("cardColumnId", () => {
  it("maps cards to their statusKey on a single-type board", () => {
    const singleCols: BoardColumn[] = WORKFLOWS.task.map((s) => ({ ...s, locked: false }));
    expect(
      cardColumnId({ statusKey: "testing", statusCategory: "review" }, singleCols, false),
    ).toBe("testing");
  });

  it("maps cards to the matching category column on the all-types board", () => {
    expect(
      cardColumnId({ statusKey: "backlog", statusCategory: "backlog" }, CATEGORY_COLUMNS, true),
    ).toBe("open");
    expect(
      cardColumnId({ statusKey: "ready", statusCategory: "todo" }, CATEGORY_COLUMNS, true),
    ).toBe("open");
    expect(
      cardColumnId({ statusKey: "fixing", statusCategory: "in_progress" }, CATEGORY_COLUMNS, true),
    ).toBe("in_progress");
    expect(
      cardColumnId({ statusKey: "verifying", statusCategory: "review" }, CATEGORY_COLUMNS, true),
    ).toBe("review");
    expect(
      cardColumnId({ statusKey: "done", statusCategory: "done" }, CATEGORY_COLUMNS, true),
    ).toBe("closed");
    expect(
      cardColumnId({ statusKey: "wont_fix", statusCategory: "canceled" }, CATEGORY_COLUMNS, true),
    ).toBe("closed");
  });
});

describe("resolveBoardDrop", () => {
  it("resolves single-type drops respecting next transitions", () => {
    const taskBoard = {
      type: "task",
      columns: WORKFLOWS.task.map((s) => ({ ...s, locked: s.gate !== null })),
      workflows: WORKFLOWS,
    };
    const c = { type: "task", statusKey: "todo", statusCategory: "todo" as const };
    expect(resolveBoardDrop(c, "in_progress", taskBoard)).toBe("in_progress");
    expect(resolveBoardDrop(c, "canceled", taskBoard)).toBe("canceled");
    expect(resolveBoardDrop(c, "done", taskBoard)).toBeNull();
    expect(resolveBoardDrop(c, "todo", taskBoard)).toBeNull();
  });

  it("picks done before canceled when dropping into closed", () => {
    const req = { type: "requirement", statusKey: "acceptance", statusCategory: "review" as const };
    expect(resolveBoardDrop(req, "closed", CATEGORY_BOARD)).toBe("done");

    const task = { type: "task", statusKey: "testing", statusCategory: "review" as const };
    expect(resolveBoardDrop(task, "closed", CATEGORY_BOARD)).toBe("done");

    // Even when canceled precedes done in workflow position, category order puts done first.
    const free = { type: "free", statusKey: "triage", statusCategory: "todo" as const };
    expect(resolveBoardDrop(free, "closed", CATEGORY_BOARD)).toBe("shipped");
  });

  it("falls back to canceled/wont_fix when done is not in next", () => {
    const task = { type: "task", statusKey: "todo", statusCategory: "todo" as const };
    expect(resolveBoardDrop(task, "closed", CATEGORY_BOARD)).toBe("canceled");

    const bug = { type: "bug", statusKey: "open", statusCategory: "todo" as const };
    expect(resolveBoardDrop(bug, "closed", CATEGORY_BOARD)).toBe("wont_fix");
  });

  it("picks backlog before todo when dropping into open", () => {
    // In `free`, triage (todo) is before icebox (backlog), but category order puts backlog first.
    const free = { type: "free", statusKey: "shipped", statusCategory: "done" as const };
    expect(resolveBoardDrop(free, "open", CATEGORY_BOARD)).toBe("icebox");

    // Requirement in review can only enter ready (todo) in open -> resolves to ready (gated).
    const req = { type: "requirement", statusKey: "review", statusCategory: "review" as const };
    expect(resolveBoardDrop(req, "open", CATEGORY_BOARD)).toBe("ready");
  });

  it("uses workflow position as tie-breaker within the same category", () => {
    // Requirement in ready allows both drafting (pos 1) and in_progress (pos 4), both in_progress.
    const req = { type: "requirement", statusKey: "ready", statusCategory: "todo" as const };
    expect(resolveBoardDrop(req, "in_progress", CATEGORY_BOARD)).toBe("drafting");
  });

  it("returns null when no status in the target column is allowed by next", () => {
    const task = { type: "task", statusKey: "todo", statusCategory: "todo" as const };
    expect(resolveBoardDrop(task, "review", CATEGORY_BOARD)).toBeNull();

    const bug = { type: "bug", statusKey: "closed", statusCategory: "done" as const };
    expect(resolveBoardDrop(bug, "review", CATEGORY_BOARD)).toBeNull();
  });

  it("excludes the card's current status when next is empty", () => {
    // `free` has empty next on all statuses; dropping shipped into closed picks wont (not shipped).
    const free = { type: "free", statusKey: "shipped", statusCategory: "done" as const };
    expect(resolveBoardDrop(free, "closed", CATEGORY_BOARD)).toBe("wont");
  });
});
