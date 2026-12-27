import type {
  GraphEdge,
  GraphNode,
  MemoryDetail,
  MemoryNodesPage,
  MemoryPageData,
  MemorySearchHit,
} from "../../page.js";

export const BODY_MAX = 8192;
export const DESC_MAX = 200;
/** Past this many memories the list is the default view (the graph gets hard to read). */
export const LIST_DEFAULT_ABOVE = 300;
/** Pages of `more` one selection may fetch (1,000 memories fit in far fewer). */
export const MAX_PAGES = 200;
export const SEARCH_DEBOUNCE_MS = 300;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Page data (the view, `select`, `delete`), or null for anything else. */
export function asPageData(v: unknown): MemoryPageData | null {
  return isObject(v) &&
    Array.isArray(v.nodes) &&
    Array.isArray(v.edges) &&
    Array.isArray(v.agents) &&
    typeof v.canAdmin === "boolean" &&
    isObject(v.selection)
    ? (v as unknown as MemoryPageData)
    : null;
}

export function asNodesPage(v: unknown): MemoryNodesPage | null {
  return isObject(v) && Array.isArray(v.nodes) && Array.isArray(v.edges) && !("selection" in v)
    ? (v as unknown as MemoryNodesPage)
    : null;
}

export const asDetail = (v: unknown): MemoryDetail | null =>
  isObject(v) && isObject(v.detail) ? (v.detail as unknown as MemoryDetail) : null;

export const asHits = (v: unknown): MemorySearchHit[] | null =>
  isObject(v) && Array.isArray(v.hits) ? (v.hits as unknown as MemorySearchHit[]) : null;

const edgeKey = (e: GraphEdge): string => `${e.kind}:${e.from}>${e.to}`;

export function mergeNodes(a: GraphNode[], b: GraphNode[]): GraphNode[] {
  const byId = new Map(a.map((n) => [n.id, n]));
  for (const n of b) byId.set(n.id, n);
  return [...byId.values()];
}

export function mergeEdges(a: GraphEdge[], b: GraphEdge[]): GraphEdge[] {
  const byKey = new Map(a.map((e) => [edgeKey(e), e]));
  for (const e of b) byKey.set(edgeKey(e), e);
  return [...byKey.values()];
}

/** What the page shows: the adopted page data plus the nodes and edges merged from `more`. */
export interface Loaded {
  source: MemoryPageData;
  nodes: GraphNode[];
  edges: GraphEdge[];
  cursor: string | null;
  pages: number;
  gen: number;
}

export const sameSelection = (a: MemoryPageData, b: MemoryPageData): boolean =>
  a.selection.agentId === b.selection.agentId && a.selection.accountId === b.selection.accountId;

/** The payload naming the selection (every action but `select` needs the agent). */
export function selPayload(d: MemoryPageData): Record<string, string> {
  const out: Record<string, string> = { accountId: d.selection.accountId };
  if (d.selection.agentId !== null) out.agentId = d.selection.agentId;
  return out;
}

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

export function compareNodePaths(a: GraphNode, b: GraphNode): number {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}
