import type { GraphEdge, GraphNode } from "../page.js";
import { MEMORY_DRIFT, SELECTION_RING, SELECTION_STROKE } from "./graph-draw.js";

export { type DrawState, draw, type Palette, readPalette } from "./graph-draw.js";

/**
 * The directory neural tree of the memory page, framework-free: the layout (the agent at the
 * centre, a node per directory chained to its parent, memories as leaves of their directory), a
 * small force simulation that refines it, hit testing, the camera and the canvas drawing.
 *
 * Encoding (spec §5.5): size = recall count, brightness = how recently it was recalled, colour =
 * type (theme tokens read from CSS at draw time, never colour literals here); solid edges are the
 * `[[links]]` the model wrote, faint dashed edges semantic neighbours.
 */

export type MemoryType = GraphNode["type"];

/** The four type directories, always drawn, in this order around the agent. */
export const TYPES: readonly MemoryType[] = ["user", "feedback", "project", "reference"];

export const AGENT_ID = "agent";
export const dirId = (path: string): string => `dir:${path}`;

/** Below this the simulation is settled and stops stepping. */
export const ALPHA_MIN = 0.005;

const DAY_MS = 86_400_000;
const AGENT_R = 13;
const DIR_R = 4.5;

export interface SimNode {
  id: string;
  kind: "agent" | "dir" | "memory";
  /** Directory segment, memory file name without `.md`, or the agent's name. */
  label: string;
  /** Directory path (`project/github`) or memory path; "" for the agent. */
  path: string;
  /** Type of a memory or of the type directory it hangs under; null for the agent. */
  type: MemoryType | null;
  /** Index of the tree parent, -1 for the agent. */
  parent: number;
  depth: number;
  /** Distance from the centre the node is held at (its ring). */
  ring: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Held where it is (the agent, a node being dragged). */
  pinned: boolean;
  r: number;
  /** 0.25..1, from the last recall. */
  brightness: number;
  /** Recalled within the last week: pulses when motion is allowed. */
  recent: boolean;
  /** Deterministic 0..1 per node, for drift and pulse phases. */
  phase: number;
  memory: GraphNode | null;
}

export interface SimEdge {
  a: number;
  b: number;
  kind: "tree" | "link" | "semantic";
  phase: number;
}

export interface Sim {
  nodes: SimNode[];
  edges: SimEdge[];
  index: Map<string, number>;
  /** Neighbours of each node over every edge kind (hover highlight). */
  adjacency: Set<number>[];
  /** Simulation heat: 1 when built, decays towards 0; below ALPHA_MIN it no longer steps. */
  alpha: number;
}

/** Node radius from the recall count: 4 + 1.2·√recalls, at most 18. */
export function radiusOf(recalls: number): number {
  return Math.min(18, 4 + 1.2 * Math.sqrt(Math.max(0, recalls)));
}

/** Brightness from the last recall: max(0.25, e^(-ageDays/30)); never recalled = 0.25. */
export function brightnessOf(lastRecalledAt: string | null, now: number): number {
  if (lastRecalledAt === null) return 0.25;
  const at = Date.parse(lastRecalledAt);
  if (Number.isNaN(at)) return 0.25;
  const ageDays = Math.max(0, (now - at) / DAY_MS);
  return Math.max(0.25, Math.exp(-ageDays / 30));
}

/** FNV-1a of a string mapped to 0..1 (stable jitter and phases, so layouts repeat). */
export function unit(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) / 0x1_0000_0000;
}

/** Ring radius of a directory at `depth` (1 = a type directory). */
const dirRing = (depth: number): number => (depth <= 0 ? 0 : 120 + (depth - 1) * 80);

export interface LayoutInput {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Label of the centre node (the agent's name). */
  agentLabel: string;
}

export interface LayoutOptions {
  now: number;
  /** The simulation this one replaces: nodes that stay keep their positions. */
  previous?: Sim | null;
}

function comparePath(a: GraphNode, b: GraphNode): number {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

interface TreeBuild {
  nodes: SimNode[];
  index: Map<string, number>;
  children: number[][];
}

function addSimNode(tree: TreeBuild, n: Omit<SimNode, "x" | "y" | "vx" | "vy" | "ring">): number {
  const i = tree.nodes.length;
  tree.nodes.push({ ...n, x: 0, y: 0, vx: 0, vy: 0, ring: 0 });
  tree.index.set(n.id, i);
  tree.children.push([]);
  if (n.parent >= 0) tree.children[n.parent]?.push(i);
  return i;
}

function ensureDirNode(tree: TreeBuild, path: string): number {
  const found = tree.index.get(dirId(path));
  if (found !== undefined) return found;
  const slash = path.lastIndexOf("/");
  const parent = slash === -1 ? 0 : ensureDirNode(tree, path.slice(0, slash));
  const first = path.split("/")[0] as MemoryType;
  return addSimNode(tree, {
    id: dirId(path),
    kind: "dir",
    label: path.slice(slash + 1),
    path,
    type: TYPES.includes(first) ? first : null,
    parent,
    depth: path.split("/").length,
    pinned: false,
    r: DIR_R,
    brightness: 1,
    recent: false,
    phase: unit(path),
    memory: null,
  });
}

function buildTreeNodes(input: LayoutInput, now: number): TreeBuild {
  const tree: TreeBuild = { nodes: [], index: new Map(), children: [] };
  addSimNode(tree, {
    id: AGENT_ID,
    kind: "agent",
    label: input.agentLabel,
    path: "",
    type: null,
    parent: -1,
    depth: 0,
    pinned: true,
    r: AGENT_R,
    brightness: 1,
    recent: false,
    phase: 0,
    memory: null,
  });
  for (const t of TYPES) ensureDirNode(tree, t);
  for (const m of [...input.nodes].sort(comparePath)) {
    if (tree.index.has(m.id)) continue;
    const parent = m.dir === "" ? 0 : ensureDirNode(tree, m.dir);
    const name = m.path.slice(m.path.lastIndexOf("/") + 1).replace(/\.md$/, "");
    const last = m.lastRecalledAt === null ? Number.NaN : Date.parse(m.lastRecalledAt);
    addSimNode(tree, {
      id: m.id,
      kind: "memory",
      label: name,
      path: m.path,
      type: m.type,
      parent,
      depth: (tree.nodes[parent]?.depth ?? 0) + 1,
      pinned: false,
      r: radiusOf(m.recalls),
      brightness: brightnessOf(m.lastRecalledAt, now),
      recent: !Number.isNaN(last) && now - last < 7 * DAY_MS,
      phase: unit(m.id),
      memory: m,
    });
  }
  return tree;
}

function buildSimEdges(
  nodes: SimNode[],
  index: Map<string, number>,
  inputEdges: GraphEdge[],
): { edges: SimEdge[]; adjacency: Set<number>[] } {
  const edges: SimEdge[] = [];
  for (let i = 1; i < nodes.length; i++) {
    const n = nodes[i] as SimNode;
    edges.push({ a: n.parent, b: i, kind: "tree", phase: n.phase });
  }
  const seen = new Set<string>();
  for (const e of inputEdges) {
    const a = index.get(e.from);
    const b = index.get(e.to);
    if (a === undefined || b === undefined || a === b) continue;
    const key = e.kind === "semantic" ? `s${Math.min(a, b)}~${Math.max(a, b)}` : `l${a}>${b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ a, b, kind: e.kind, phase: unit(key) });
  }
  const adjacency = nodes.map(() => new Set<number>());
  for (const e of edges) {
    adjacency[e.a]?.add(e.b);
    adjacency[e.b]?.add(e.a);
  }
  return { edges, adjacency };
}

function placeSubtree(
  nodes: SimNode[],
  children: number[][],
  weight: number[],
  i: number,
  from: number,
  to: number,
): void {
  const n = nodes[i] as SimNode;
  const kids = children[i] ?? [];
  let at = from;
  const total = kids.reduce((s, c) => s + (weight[c] ?? 1), 0);
  kids.forEach((c, k) => {
    const span = ((to - from) * (weight[c] ?? 1)) / Math.max(1, total);
    const child = nodes[c] as SimNode;
    const angle = at + span / 2 + (child.phase - 0.5) * span * 0.3;
    const baseRing = n.kind === "agent" ? 70 : n.ring;
    child.ring =
      child.kind === "dir" ? dirRing(child.depth) : baseRing + 46 + (k % 3) * 20 + child.r;
    child.x = Math.cos(angle) * child.ring;
    child.y = Math.sin(angle) * child.ring;
    placeSubtree(nodes, children, weight, c, at, at + span);
    at += span;
  });
}

function applyRadialLayout(nodes: SimNode[], children: number[][]): void {
  // the radial start: sectors by weight (memories below a node, at least 1)
  const weight = new Array<number>(nodes.length).fill(0);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const own = nodes[i]?.kind === "memory" ? 1 : 0;
    const sum = (children[i] ?? []).reduce((s, c) => s + (weight[c] ?? 0), 0);
    weight[i] = Math.max(1, own + sum);
  }
  placeSubtree(nodes, children, weight, 0, -Math.PI / 2, (3 * Math.PI) / 2);
}

function restorePreviousPositions(nodes: SimNode[], prev: Sim | null): void {
  if (prev === null) return;
  for (const n of nodes) {
    const j = prev.index.get(n.id);
    const old = j === undefined ? undefined : prev.nodes[j];
    if (old === undefined) continue;
    n.x = old.x;
    n.y = old.y;
  }
}

/**
 * Builds the tree (agent, the four type directories, deeper directories, memories in path order),
 * the cross edges, and a radial starting layout: each subtree gets an angular sector proportional to
 * its memories, directories sit on rings, leaves just outside their directory's ring.
 */
export function layout(input: LayoutInput, opts: LayoutOptions): Sim {
  const { nodes, index, children } = buildTreeNodes(input, opts.now);
  const { edges, adjacency } = buildSimEdges(nodes, index, input.edges);
  applyRadialLayout(nodes, children);
  const prev = opts.previous ?? null;
  restorePreviousPositions(nodes, prev);
  return { nodes, edges, index, adjacency, alpha: prev === null ? 1 : 0.4 };
}

const GRID_CELL = 110;

function buildSpatialGrid(nodes: SimNode[]): Map<string, number[]> {
  const grid = new Map<string, number[]>();
  nodes.forEach((n, i) => {
    const key = `${Math.floor(n.x / GRID_CELL)},${Math.floor(n.y / GRID_CELL)}`;
    const list = grid.get(key);
    if (list === undefined) grid.set(key, [i]);
    else list.push(i);
  });
  return grid;
}

function applyPairRepulsion(a: SimNode, b: SimNode, alpha: number): void {
  let dx = b.x - a.x;
  let dy = b.y - a.y;
  let d2 = dx * dx + dy * dy;
  if (d2 === 0) {
    dx = (a.phase - b.phase) * 0.1 + 0.01;
    dy = 0.01;
    d2 = dx * dx + dy * dy;
  }
  if (d2 > GRID_CELL * GRID_CELL) return;
  const d = Math.sqrt(d2);
  // a 1/d charge, plus a collision push when the circles (with a gap) overlap
  let f = (60 * alpha) / d;
  const min = a.r + b.r + 6;
  if (d < min) f += (min - d) * 0.5;
  const fx = (dx / d) * f;
  const fy = (dy / d) * f;
  a.vx -= fx;
  a.vy -= fy;
  b.vx += fx;
  b.vy += fy;
}

function applyNodeRepulsion(
  nodes: SimNode[],
  grid: Map<string, number[]>,
  i: number,
  alpha: number,
): void {
  const a = nodes[i] as SimNode;
  const gx = Math.floor(a.x / GRID_CELL);
  const gy = Math.floor(a.y / GRID_CELL);
  for (let ox = -1; ox <= 1; ox++) {
    for (let oy = -1; oy <= 1; oy++) {
      for (const j of grid.get(`${gx + ox},${gy + oy}`) ?? []) {
        if (j > i) applyPairRepulsion(a, nodes[j] as SimNode, alpha);
      }
    }
  }
}

function applyEdgeSprings(nodes: SimNode[], edges: SimEdge[], alpha: number): void {
  for (const e of edges) {
    if (e.kind === "semantic") continue;
    const a = nodes[e.a] as SimNode;
    const b = nodes[e.b] as SimNode;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    const rest = e.kind === "tree" ? Math.max(30, b.ring - a.ring) : 90;
    const k = ((d - rest) / d) * alpha * (e.kind === "tree" ? 0.12 : 0.015);
    a.vx += dx * k * 0.5;
    a.vy += dy * k * 0.5;
    b.vx -= dx * k * 0.5;
    b.vy -= dy * k * 0.5;
  }
}

function applyRingPull(nodes: SimNode[], alpha: number): void {
  for (const n of nodes) {
    if (n.kind === "agent") continue;
    const d = Math.sqrt(n.x * n.x + n.y * n.y) || 1;
    const k = ((n.ring - d) / d) * 0.08 * alpha;
    n.vx += n.x * k;
    n.vy += n.y * k;
  }
}

function integrateNodes(nodes: SimNode[]): void {
  for (const n of nodes) {
    if (n.pinned) {
      n.vx = 0;
      n.vy = 0;
      if (n.kind === "agent") {
        n.x = 0;
        n.y = 0;
      }
      continue;
    }
    n.vx *= 0.6;
    n.vy *= 0.6;
    n.x += n.vx;
    n.y += n.vy;
  }
}

/** One tick of the forces (repulsion and collision on a grid, tree springs, ring pull, link pull). */
export function step(sim: Sim): number {
  const { nodes, edges, alpha } = sim;
  const grid = buildSpatialGrid(nodes);
  for (let i = 0; i < nodes.length; i++) {
    applyNodeRepulsion(nodes, grid, i, alpha);
  }
  applyEdgeSprings(nodes, edges, alpha);
  applyRingPull(nodes, alpha);
  integrateNodes(nodes);
  sim.alpha += (0 - sim.alpha) * 0.03;
  return sim.alpha;
}

/** Steps until settled (reduced motion: the layout settles once, then stays). */
export function settle(sim: Sim, maxTicks = 240): void {
  for (let t = 0; t < maxTicks && sim.alpha >= ALPHA_MIN; t++) step(sim);
  sim.alpha = 0;
}

/** The topmost node under a world point (with `slop` world units of grace), or -1. */
export function hitTest(sim: Sim, x: number, y: number, slop = 3): number {
  let best = -1;
  let bestD = Number.POSITIVE_INFINITY;
  for (let i = sim.nodes.length - 1; i >= 0; i--) {
    const n = sim.nodes[i] as SimNode;
    const d = Math.hypot(n.x - x, n.y - y);
    if (d <= n.r + slop && d < bestD) {
      best = i;
      bestD = d;
    }
  }
  return best;
}

/** Screen = world · k + (x, y). */
export interface Camera {
  x: number;
  y: number;
  k: number;
}

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 4;

/** Largest unobstructed strip along an edge, measured in CSS pixels before the control inset.
 * Prefer a full-width row; a column keeps the actions reachable when the row is too short. */
export function controlStrip(
  width: number,
  height: number,
  selected: { x: number; y: number; r: number } | undefined,
  zoom: number,
  motion: boolean,
) {
  if (!selected) return { edge: "top", space: height };
  // The outline scales with the camera, but its stroke stays two CSS pixels wide.
  const clearance =
    (selected.r + SELECTION_RING + (motion ? MEMORY_DRIFT : 0)) * zoom + SELECTION_STROKE / 2;
  const vertical = Math.floor(
    Math.min(height, Math.max(selected.y, height - selected.y) - clearance),
  );
  const horizontal = Math.floor(
    Math.min(width, Math.max(selected.x, width - selected.x) - clearance),
  );
  // Leave room for the 44 px touch target, padding, borders and both stage insets.
  if (vertical >= 128 || (vertical >= 72 && horizontal < 156)) {
    return { edge: selected.y < height / 2 ? "bottom" : "top", space: vertical };
  }
  if (horizontal >= 104)
    return { edge: selected.x < width / 2 ? "right" : "left", space: horizontal };
  return { edge: "hidden", space: 0 };
}

export const toWorld = (cam: Camera, sx: number, sy: number): { x: number; y: number } => ({
  x: (sx - cam.x) / cam.k,
  y: (sy - cam.y) / cam.k,
});

/** The camera that shows every node in a `w` × `h` viewport. */
export function fitCamera(sim: Sim, w: number, h: number, pad = 48): Camera {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const n of sim.nodes) {
    minX = Math.min(minX, n.x - n.r);
    minY = Math.min(minY, n.y - n.r);
    maxX = Math.max(maxX, n.x + n.r);
    maxY = Math.max(maxY, n.y + n.r);
  }
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const k = Math.min(1.6, Math.max(MIN_ZOOM, Math.min((w - 2 * pad) / bw, (h - 2 * pad) / bh)));
  return { k, x: w / 2 - ((minX + maxX) / 2) * k, y: h / 2 - ((minY + maxY) / 2) * k };
}

/** Zooms by `factor` around the screen point (sx, sy). */
export function zoomAt(cam: Camera, sx: number, sy: number, factor: number): Camera {
  const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, cam.k * factor));
  const w = toWorld(cam, sx, sy);
  return { k, x: sx - w.x * k, y: sy - w.y * k };
}
