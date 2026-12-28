import type { Camera, MemoryType, Sim, SimNode } from "./graph.js";

export const MEMORY_DRIFT = 1.4;
export const SELECTION_RING = 3.5;
export const SELECTION_STROKE = 2;

/** The colours and font the canvas draws with, read from CSS custom properties. */
export interface Palette {
  type: Record<MemoryType, string>;
  agent: string;
  ink: string;
  muted: string;
  faint: string;
  bg: string;
  font: string;
}

/**
 * Reads the palette from the element's computed style: the plugin's `--cx-memory-type-*` tokens
 * (its stylesheet maps them to theme tokens, so a theme can restyle them), else the theme tokens
 * themselves, else CSS system colours.
 */
export function readPalette(el: Element): Palette {
  const cs = getComputedStyle(el);
  const v = (name: string, fallback: string): string =>
    cs.getPropertyValue(name).trim() || fallback;
  const ink = v("--cb-ink", "CanvasText");
  const accent = v("--cb-accent", ink);
  return {
    type: {
      user: v("--cx-memory-type-user", accent),
      feedback: v("--cx-memory-type-feedback", v("--cb-warn", ink)),
      project: v("--cx-memory-type-project", v("--cb-ok", ink)),
      reference: v("--cx-memory-type-reference", ink),
    },
    agent: v("--cx-memory-agent", accent),
    ink,
    muted: v("--cb-muted", "GrayText"),
    faint: v("--cb-faint", "GrayText"),
    bg: v("--cb-bg", "Canvas"),
    font: v("--cb-font", "monospace"),
  };
}

export interface DrawState {
  width: number;
  height: number;
  dpr: number;
  /** Milliseconds; only read when `motion` is on. */
  time: number;
  /** Drift and pulses (off under reduced motion). */
  motion: boolean;
  /** Hovered or keyboard-focused node index, or -1: it and its neighbours stay lit. */
  hover: number;
  /** Keyboard focus ring, or -1. */
  focus: number;
  /** The memory open in the side panel, or null. */
  selectedId: string | null;
  /** Search hits: when set, everything else dims. */
  highlight: ReadonlySet<string> | null;
}

type Point = { x: number; y: number };

interface FrameContext {
  ctx: CanvasRenderingContext2D;
  sim: Sim;
  cam: Camera;
  pal: Palette;
  st: DrawState;
  lit: Set<number>;
  pos: Point[];
  px: number;
  dimOf: (i: number) => number;
}

/** Quadratic control point of a tree edge: the parent's ring along the child's angle (a dendrogram curve). */
function control(p: SimNode, c: SimNode): Point {
  const pr = Math.hypot(p.x, p.y);
  const ca = Math.atan2(c.y, c.x);
  if (pr < 1) return { x: (p.x + c.x) / 2, y: (p.y + c.y) / 2 };
  return { x: Math.cos(ca) * pr, y: Math.sin(ca) * pr };
}

function bezier(a: Point, c: Point, b: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * a.x + 2 * u * t * c.x + t * t * b.x,
    y: u * u * a.y + 2 * u * t * c.y + t * t * b.y,
  };
}

function colourOf(pal: Palette, n: SimNode): string {
  if (n.kind === "agent") return pal.agent;
  if (n.type === null) return pal.muted;
  return pal.type[n.type];
}

function labelAlphaOf(kind: SimNode["kind"]): number {
  if (kind === "memory") return 0.9;
  if (kind === "dir") return 0.75;
  return 1;
}

const graphemes =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Preserve the full name in the selector and layout. Only the canvas caption is shortened. */
function agentCaption(ctx: CanvasRenderingContext2D, name: string, room: number): string {
  if (room <= 0) return "";
  if (ctx.measureText(name).width <= room) return name;
  if (ctx.measureText("…").width > room) return "";
  if (!graphemes) return "…";
  let prefix = "";
  for (const { segment } of graphemes.segment(name)) {
    if (ctx.measureText(`${prefix + segment}…`).width > room) break;
    prefix += segment;
  }
  return `${prefix}…`;
}

function driftPos(n: SimNode, st: DrawState): Point {
  if (!st.motion || n.kind !== "memory") return { x: n.x, y: n.y };
  const p = n.phase * Math.PI * 2;
  return {
    x: n.x + Math.sin(st.time / 1700 + p) * MEMORY_DRIFT,
    y: n.y + Math.cos(st.time / 2100 + p) * MEMORY_DRIFT,
  };
}

function buildLitSet(sim: Sim, hover: number): Set<number> {
  const lit = new Set<number>();
  if (hover >= 0) {
    lit.add(hover);
    for (const j of sim.adjacency[hover] ?? []) lit.add(j);
  }
  return lit;
}

function drawSemanticEdges(f: FrameContext): void {
  const { ctx, sim, pal, pos, px, dimOf } = f;
  ctx.setLineDash([3 * px, 4 * px]);
  ctx.lineWidth = px;
  ctx.strokeStyle = pal.muted;
  for (const e of sim.edges) {
    if (e.kind !== "semantic") continue;
    const a = pos[e.a] as Point;
    const b = pos[e.b] as Point;
    ctx.globalAlpha = 0.28 * Math.min(dimOf(e.a), dimOf(e.b));
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

function drawTreeEdges(f: FrameContext): void {
  const { ctx, sim, pal, pos, px, dimOf } = f;
  const { nodes } = sim;
  for (const e of sim.edges) {
    if (e.kind !== "tree") continue;
    const p = nodes[e.a] as SimNode;
    const c = nodes[e.b] as SimNode;
    const a = pos[e.a] as Point;
    const b = pos[e.b] as Point;
    const cp = control(p, c);
    ctx.globalAlpha =
      (c.kind === "dir" ? 0.45 : 0.22 + 0.25 * c.brightness) * Math.min(dimOf(e.a), dimOf(e.b));
    ctx.strokeStyle = colourOf(pal, c);
    ctx.lineWidth = (c.kind === "dir" ? 1.4 : 1) * px;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.quadraticCurveTo(cp.x, cp.y, b.x, b.y);
    ctx.stroke();
  }
}

function drawLinkEdges(f: FrameContext): void {
  const { ctx, sim, pal, pos, px, dimOf } = f;
  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 1.2 * px;
  for (const e of sim.edges) {
    if (e.kind !== "link") continue;
    const a = pos[e.a] as Point;
    const b = pos[e.b] as Point;
    ctx.globalAlpha = 0.5 * Math.min(dimOf(e.a), dimOf(e.b));
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
}

function drawEdgePulses(f: FrameContext): void {
  const { ctx, sim, pal, st, pos, px, dimOf } = f;
  if (!st.motion) return;
  const { nodes } = sim;
  for (const e of sim.edges) {
    const c = nodes[e.b] as SimNode;
    if (e.kind === "semantic" || (e.kind === "tree" && !c.recent)) continue;
    const t = (st.time / (e.kind === "link" ? 3200 : 2600) + e.phase) % 1;
    const a = pos[e.a] as Point;
    const b = pos[e.b] as Point;
    const at =
      e.kind === "tree"
        ? bezier(a, control(nodes[e.a] as SimNode, c), b, t)
        : { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    ctx.globalAlpha = Math.sin(Math.PI * t) * 0.9 * Math.min(dimOf(e.a), dimOf(e.b));
    ctx.fillStyle = e.kind === "link" ? pal.ink : colourOf(pal, c);
    ctx.beginPath();
    ctx.arc(at.x, at.y, 1.8 * px, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawDirNode(f: FrameContext, n: SimNode, p: Point, dim: number, colour: string): void {
  const { ctx, pal, px } = f;
  ctx.globalAlpha = dim;
  ctx.fillStyle = pal.bg;
  ctx.strokeStyle = colour;
  ctx.lineWidth = 1.4 * px;
  ctx.beginPath();
  ctx.arc(p.x, p.y, n.r, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
}

function drawAgentNode(f: FrameContext, n: SimNode, p: Point, dim: number, colour: string): void {
  const { ctx, st, px } = f;
  const breathe = st.motion ? Math.sin(st.time / 900) * 2 : 0;
  ctx.fillStyle = colour;
  ctx.globalAlpha = 0.12 * dim;
  ctx.beginPath();
  ctx.arc(p.x, p.y, n.r * 2.4 + breathe, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 0.35 * dim;
  ctx.strokeStyle = colour;
  ctx.lineWidth = px;
  ctx.beginPath();
  ctx.arc(p.x, p.y, n.r + 6 + breathe / 2, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = dim;
  ctx.beginPath();
  ctx.arc(p.x, p.y, n.r, 0, Math.PI * 2);
  ctx.fill();
}

function drawMemoryNode(f: FrameContext, n: SimNode, p: Point, dim: number, colour: string): void {
  const { ctx, pal, st, px } = f;
  if (n.brightness > 0.4) {
    ctx.globalAlpha = 0.14 * n.brightness * dim;
    ctx.fillStyle = colour;
    ctx.beginPath();
    ctx.arc(p.x, p.y, n.r * 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
  if (st.motion && n.recent) {
    const t = (st.time / 2400 + n.phase) % 1;
    ctx.globalAlpha = (1 - t) * 0.5 * dim;
    ctx.strokeStyle = colour;
    ctx.lineWidth = px;
    ctx.beginPath();
    ctx.arc(p.x, p.y, n.r + 2 + t * 10, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.globalAlpha = (0.3 + 0.7 * n.brightness) * dim;
  ctx.fillStyle = colour;
  ctx.beginPath();
  ctx.arc(p.x, p.y, n.r, 0, Math.PI * 2);
  ctx.fill();
  if (st.highlight?.has(n.id) === true) {
    ctx.globalAlpha = 0.9;
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.5 * px;
    ctx.beginPath();
    ctx.arc(p.x, p.y, n.r + 4, 0, Math.PI * 2);
    ctx.stroke();
  }
  if (n.id === st.selectedId) {
    ctx.globalAlpha = 1;
    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = SELECTION_STROKE * px;
    ctx.beginPath();
    ctx.arc(p.x, p.y, n.r + SELECTION_RING, 0, Math.PI * 2);
    ctx.stroke();
  }
}

function drawNodes(f: FrameContext): void {
  const { sim, pal, pos, dimOf } = f;
  sim.nodes.forEach((n, i) => {
    const p = pos[i] as Point;
    const dim = dimOf(i);
    const colour = colourOf(pal, n);
    if (n.kind === "dir") drawDirNode(f, n, p, dim, colour);
    else if (n.kind === "agent") drawAgentNode(f, n, p, dim, colour);
    else drawMemoryNode(f, n, p, dim, colour);
  });
}

function drawFocusRing(f: FrameContext): void {
  const { ctx, sim, pal, st, pos, px } = f;
  if (st.focus < 0) return;
  const n = sim.nodes[st.focus];
  const p = pos[st.focus];
  if (n === undefined || p === undefined) return;
  ctx.globalAlpha = 1;
  ctx.strokeStyle = pal.agent;
  ctx.setLineDash([3 * px, 3 * px]);
  ctx.lineWidth = 1.5 * px;
  ctx.beginPath();
  ctx.arc(p.x, p.y, n.r + 7, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
}

function shouldShowLabel(f: FrameContext, n: SimNode, i: number): boolean {
  const { cam, lit, st } = f;
  if (n.kind !== "memory") return true;
  if (cam.k >= 1.35 || lit.has(i) || i === st.focus || n.id === st.selectedId) return true;
  return st.highlight?.has(n.id) ?? false;
}

function drawLabels(f: FrameContext): void {
  const { ctx, sim, cam, pal, st, pos, px, dimOf } = f;
  ctx.textBaseline = "middle";
  sim.nodes.forEach((n, i) => {
    if (!shouldShowLabel(f, n, i)) return;
    const p = pos[i] as Point;
    const dim = dimOf(i);
    const size = n.kind === "agent" ? 12 : 11;
    ctx.font = `${n.kind === "dir" ? "" : "500 "}${size * px}px ${pal.font}`;
    ctx.globalAlpha = labelAlphaOf(n.kind) * dim;
    ctx.fillStyle = n.kind === "dir" ? pal.muted : pal.ink;
    if (n.kind === "agent") {
      ctx.textAlign = "center";
      const center = cam.x + p.x * cam.k;
      const room = Math.min(168, st.width * 0.4, 2 * (Math.min(center, st.width - center) - 8));
      ctx.fillText(agentCaption(ctx, n.label, room * px), p.x, p.y + n.r + 18 * px);
    } else {
      ctx.textAlign = "left";
      const label = n.kind === "dir" ? `${n.label}/` : n.label;
      ctx.fillText(label, p.x + n.r + 5 * px, p.y);
    }
  });
}

/** Draws one frame. */
export function draw(
  ctx: CanvasRenderingContext2D,
  sim: Sim,
  cam: Camera,
  pal: Palette,
  st: DrawState,
): void {
  const { nodes } = sim;
  const k = cam.k;
  ctx.setTransform(st.dpr, 0, 0, st.dpr, 0, 0);
  ctx.clearRect(0, 0, st.width, st.height);
  ctx.translate(cam.x, cam.y);
  ctx.scale(k, k);

  const lit = buildLitSet(sim, st.hover);
  const dimOf = (i: number): number => {
    const n = nodes[i] as SimNode;
    if (lit.size > 0) return lit.has(i) ? 1 : 0.15;
    if (st.highlight !== null) return n.kind !== "memory" || st.highlight.has(n.id) ? 1 : 0.15;
    return 1;
  };
  const frame: FrameContext = {
    ctx,
    sim,
    cam,
    pal,
    st,
    lit,
    pos: nodes.map((n) => driftPos(n, st)),
    px: 1 / k,
    dimOf,
  };

  // semantic neighbours: faint dashes
  drawSemanticEdges(frame);
  // the tree: dendrogram curves in the colour of the branch
  drawTreeEdges(frame);
  // links the model wrote: solid
  drawLinkEdges(frame);
  // pulses: a spark along each link, and from each recently recalled memory's directory to it
  drawEdgePulses(frame);
  drawNodes(frame);
  drawFocusRing(frame);
  // labels: the agent and directories always; memories when zoomed in, lit, hit or selected
  drawLabels(frame);
  ctx.globalAlpha = 1;
}
