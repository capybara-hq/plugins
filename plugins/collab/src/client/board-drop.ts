import type {
  BoardCard,
  BoardColumn,
  ProjectBoardResult,
  StatusCategory,
} from "../page/contract.js";

/**
 * The column id a card belongs to: on a single-type board its own status key; on the all-types
 * category board the category column that gathers its status category.
 */
export function cardColumnId(
  card: Pick<BoardCard, "statusKey" | "statusCategory">,
  columns: readonly BoardColumn[],
  isCategoryBoard: boolean,
): string {
  if (!isCategoryBoard) return card.statusKey;
  const col = columns.find((c) => c.categories?.includes(card.statusCategory));
  return col?.key ?? card.statusKey;
}

/**
 * Resolves the target status key when dropping `card` into `targetColumnId`, or null when the
 * drop is not allowed by the card's workflow.
 *
 * - Single-type board (`board.type !== null`): the column key is the target status key; allowed
 *   when it differs from the card's current status and is permitted by the current status's `next`
 *   (empty `next` means any status).
 * - Category board (`board.type === null`): candidates are the statuses of the card's own workflow
 *   whose category belongs to the target column, allowed by the current status's `next` (empty =
 *   any), excluding the card's current status. Candidates are ordered by the column's category
 *   order (`open`: `backlog` then `todo`; `closed`: `done` then `canceled`) and then by workflow
 *   position; the first candidate wins.
 */
export function resolveBoardDrop(
  card: Pick<BoardCard, "type" | "statusKey" | "statusCategory">,
  targetColumnId: string,
  board: Pick<ProjectBoardResult, "type" | "columns" | "workflows">,
): string | null {
  if (board.type !== null) {
    if (card.statusKey === targetColumnId) return null;
    if (!board.columns.some((c) => c.key === targetColumnId)) return null;
    const current =
      board.columns.find((c) => c.key === card.statusKey) ??
      board.workflows[card.type]?.find((s) => s.key === card.statusKey);
    const next = current?.next ?? [];
    if (next.length > 0 && !next.includes(targetColumnId)) return null;
    return targetColumnId;
  }

  const targetCol = board.columns.find((c) => c.key === targetColumnId);
  const categories = targetCol?.categories;
  if (categories === undefined || categories.length === 0) return null;

  const workflow = board.workflows[card.type];
  if (workflow === undefined) return null;
  const current = workflow.find((s) => s.key === card.statusKey);
  if (current === undefined) return null;

  const categoryRank = new Map<StatusCategory, number>(categories.map((cat, idx) => [cat, idx]));
  let bestKey: string | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const status of workflow) {
    if (status.key === card.statusKey) continue;
    const rank = categoryRank.get(status.category);
    if (rank === undefined) continue;
    if (current.next.length > 0 && !current.next.includes(status.key)) continue;
    if (rank < bestRank) {
      bestRank = rank;
      bestKey = status.key;
      if (bestRank === 0) break;
    }
  }
  return bestKey;
}
