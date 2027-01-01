import type { KeyboardEvent, PointerEvent } from "react";
import type { GraphNode } from "../../page.js";
import {
  type Camera,
  controlStrip,
  draw,
  fitCamera,
  hitTest,
  readPalette,
  type Sim,
  toWorld,
  zoomAt,
} from "../graph.js";

import { navigationTarget, selectionPoint, setCompactControls } from "../memory-controls.js";
export interface DragState {
  node: number;
  sx: number;
  sy: number;
  lastX: number;
  lastY: number;
  moved: boolean;
}

export interface CanvasSize {
  w: number;
  h: number;
  dpr: number;
}

export interface GraphTip {
  x: number;
  y: number;
  node: GraphNode;
}

export interface GraphInteractionProps {
  motion: boolean;
  selectedId: string | null;
  highlight: ReadonlySet<string> | null;
  onOpen(id: string, trigger?: HTMLCanvasElement): void;
  onEscape(): void;
}

export interface GraphStateRefs {
  sim: { current: Sim | null };
  cam: { current: Camera };
  size: { current: CanvasSize };
  hover: { current: number };
  focus: { current: number };
  /** The camera was moved by hand: stop fitting it automatically. */
  moved: { current: boolean };
  touches: { current: Map<number, { sx: number; sy: number }> };
  drag: { current: DragState | null };
  props: { current: GraphInteractionProps };
}

export function paintGraphCanvas(
  canvas: HTMLCanvasElement | null,
  refs: GraphStateRefs,
  time = 0,
): void {
  const sim = refs.sim.current;
  if (canvas === null || sim === null) return;
  const ctx = canvas.getContext("2d");
  if (ctx === null) return;
  const { w, h, dpr } = refs.size.current;
  const p = refs.props.current;
  // Follow the selected node during pan, zoom and simulation without changing the camera.
  const stage = canvas.parentElement;
  const selected = selectionPoint(sim, p.selectedId, refs.cam.current);
  if (stage) {
    const { edge, space } = controlStrip(w, h, selected, refs.cam.current.k, p.motion);
    if (stage.dataset.controls !== edge) {
      // At extreme zoom a selection can fill the stage. Keep keyboard fit reachable.
      if (
        edge === "hidden" &&
        stage.contains(document.activeElement) &&
        document.activeElement !== canvas
      ) {
        canvas.focus({ preventScroll: true });
      }
      stage.dataset.controls = edge;
    }
    const side = edge === "left" || edge === "right";
    const availableWidth = side ? space : w;
    // Keep the whole panel scrollable if the strip cannot fit a useful legend row.
    stage.toggleAttribute("data-short-strip", (side ? h : space) < 120);
    setCompactControls(stage, availableWidth);
    const limit = `${space}px`;
    if (stage.style.getPropertyValue("--cx-memory-space") !== limit) {
      stage.style.setProperty("--cx-memory-space", limit);
    }
  }
  draw(ctx, sim, refs.cam.current, readPalette(canvas), {
    width: w,
    height: h,
    dpr,
    time,
    motion: p.motion,
    hover: refs.hover.current >= 0 ? refs.hover.current : refs.focus.current,
    focus: refs.focus.current,
    selectedId: p.selectedId,
    highlight: p.highlight,
  });
}

export function fitGraphCamera(refs: GraphStateRefs): void {
  const sim = refs.sim.current;
  const { w, h } = refs.size.current;
  if (sim === null || w === 0 || h === 0) return;
  refs.cam.current = fitCamera(sim, w, h);
}

function pointerLocal(e: PointerEvent<HTMLCanvasElement>): { sx: number; sy: number } {
  const rect = e.currentTarget.getBoundingClientRect();
  return { sx: e.clientX - rect.left, sy: e.clientY - rect.top };
}

/**
 * Applies a pointer drag delta to either the dragged node or the camera pan.
 * Returns `true` if movement crossed the drag threshold and changed state.
 */
function applyDragMove(
  sim: Sim,
  refs: GraphStateRefs,
  drag: DragState,
  sx: number,
  sy: number,
  motionOn: boolean,
): boolean {
  if (!drag.moved && Math.hypot(sx - drag.sx, sy - drag.sy) < 4) return false;
  drag.moved = true;
  const n = drag.node >= 0 ? sim.nodes[drag.node] : undefined;
  if (n !== undefined && n.kind !== "agent") {
    const w = toWorld(refs.cam.current, sx, sy);
    n.x = w.x;
    n.y = w.y;
    n.pinned = true;
    if (motionOn) sim.alpha = Math.max(sim.alpha, 0.25);
  } else {
    refs.moved.current = true;
    const c = refs.cam.current;
    refs.cam.current = { ...c, x: c.x + sx - drag.lastX, y: c.y + sy - drag.lastY };
  }
  drag.lastX = sx;
  drag.lastY = sy;
  return true;
}

export function handleCanvasPointerDown(
  refs: GraphStateRefs,
  e: PointerEvent<HTMLCanvasElement>,
  setTip: (tip: GraphTip | null) => void,
): void {
  const sim = refs.sim.current;
  if (sim === null) return;
  const { sx, sy } = pointerLocal(e);
  e.currentTarget.setPointerCapture?.(e.pointerId);
  if (e.pointerType === "touch") {
    refs.touches.current.set(e.pointerId, { sx, sy });
    if (refs.touches.current.size > 1) {
      endDrag(refs, false);
      setTip(null);
      return;
    }
  }
  const w = toWorld(refs.cam.current, sx, sy);
  const node = hitTest(sim, w.x, w.y, 4 / refs.cam.current.k);
  refs.drag.current = { node, sx, sy, lastX: sx, lastY: sy, moved: false };
}

function moveTouch(
  refs: GraphStateRefs,
  id: number,
  sx: number,
  sy: number,
  paint: () => void,
): boolean {
  const points = refs.touches.current;
  const prev = points.get(id);
  if (!prev) return true;
  points.set(id, { sx, sy });
  if (points.size === 2) {
    const other = [...points.values()].find((point) => point !== points.get(id));
    if (!other) return true;
    const oldDistance = Math.hypot(prev.sx - other.sx, prev.sy - other.sy);
    const distance = Math.hypot(sx - other.sx, sy - other.sy);
    if (oldDistance && distance) {
      refs.moved.current = true;
      // Zoom around the previous midpoint, then follow its translation.
      const cam = zoomAt(
        refs.cam.current,
        (prev.sx + other.sx) / 2,
        (prev.sy + other.sy) / 2,
        distance / oldDistance,
      );
      refs.cam.current = { ...cam, x: cam.x + (sx - prev.sx) / 2, y: cam.y + (sy - prev.sy) / 2 };
      if (!refs.props.current.motion) paint();
    }
    return true;
  }
  // A pinch consumes both touches until release, even if one finger lifts early.
  return !refs.drag.current;
}

export function handleCanvasPointerMove(
  refs: GraphStateRefs,
  e: PointerEvent<HTMLCanvasElement>,
  setTip: (tip: GraphTip | null) => void,
  paint: () => void,
): void {
  const sim = refs.sim.current;
  if (sim === null) return;
  const { sx, sy } = pointerLocal(e);
  const drag = refs.drag.current;
  const motionOn = refs.props.current.motion;
  if (e.pointerType === "touch" && moveTouch(refs, e.pointerId, sx, sy, paint)) return;
  if (drag !== null) {
    if (applyDragMove(sim, refs, drag, sx, sy, motionOn)) {
      setTip(null);
      if (!motionOn) paint();
    }
    return;
  }
  const w = toWorld(refs.cam.current, sx, sy);
  const i = hitTest(sim, w.x, w.y, 4 / refs.cam.current.k);
  if (i !== refs.hover.current) {
    refs.hover.current = i;
    const memory = i >= 0 ? (sim.nodes[i]?.memory ?? null) : null;
    setTip(memory === null ? null : { x: sx, y: sy, node: memory });
    if (!motionOn) paint();
  }
}

export function handleCanvasPointerEnd(refs: GraphStateRefs, e: PointerEvent<HTMLCanvasElement>) {
  refs.touches.current.delete(e.pointerId);
  endDrag(refs, e.type === "pointerup");
}
function endDrag(refs: GraphStateRefs, activate: boolean): void {
  const drag = refs.drag.current;
  refs.drag.current = null;
  const sim = refs.sim.current;
  if (drag === null || sim === null) return;
  const n = drag.node >= 0 ? sim.nodes[drag.node] : undefined;
  if (drag.moved) {
    // a dragged node stays where it was dropped only under reduced motion; otherwise it drifts back in
    if (n !== undefined && n.kind !== "agent" && refs.props.current.motion) n.pinned = false;
    return;
  }
  if (activate && n?.memory) refs.props.current.onOpen(n.memory.id);
}

export function handleCanvasPointerLeave(
  refs: GraphStateRefs,
  setTip: (tip: GraphTip | null) => void,
  paint: () => void,
): void {
  if (refs.drag.current !== null) return;
  refs.hover.current = -1;
  setTip(null);
  if (!refs.props.current.motion) paint();
}

/** Pans the camera if the newly focused node sits outside the visible viewport margin. */
function panToFocusedNode(node: { x: number; y: number } | undefined, refs: GraphStateRefs): void {
  if (node === undefined) return;
  const { w, h } = refs.size.current;
  const c = refs.cam.current;
  const sx = node.x * c.k + c.x;
  const sy = node.y * c.k + c.y;
  if (w > 0 && (sx < 40 || sy < 40 || sx > w - 40 || sy > h - 40)) {
    refs.moved.current = true;
    refs.cam.current = { ...c, x: w / 2 - node.x * c.k, y: h / 2 - node.y * c.k };
  }
}

/** Keyboard navigation: step through memories in path order, Enter opens, Escape closes panel. */
export function handleCanvasKeyDown(
  refs: GraphStateRefs,
  e: KeyboardEvent<HTMLCanvasElement>,
  setFocused: (node: GraphNode | null) => void,
  paint: () => void,
): void {
  const sim = refs.sim.current;
  if (sim === null) return;
  if (e.defaultPrevented) return;
  if (e.key === "0" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    refs.moved.current = false;
    fitGraphCamera(refs);
    paint();
    return;
  }
  const order = sim.nodes.flatMap((n, i) => (n.kind === "memory" ? [i] : []));
  if (order.length === 0) return;

  if (e.key === "Enter" || e.key === " ") {
    const memory = sim.nodes[refs.focus.current]?.memory;
    if (memory) {
      e.preventDefault();
      refs.props.current.onOpen(memory.id, e.currentTarget);
    }
    return;
  }
  if (e.key === "Escape") {
    // consume the key only when it closed the open panel, so with nothing open it still
    // reaches the page (fullscreen leaves on it)
    if (refs.props.current.selectedId !== null) e.preventDefault();
    refs.props.current.onEscape();
    return;
  }
  const next = navigationTarget(e.key, order, refs.focus.current);
  if (next === undefined) return;
  e.preventDefault();
  focusNode(refs, next, setFocused, paint);
}

export function handleCanvasFocus(
  refs: GraphStateRefs,
  setFocused: (node: GraphNode | null) => void,
  paint: () => void,
): void {
  const selected = refs.props.current.selectedId;
  if (selected === null) return;
  const index = refs.sim.current?.nodes.findIndex((node) => node.memory?.id === selected);
  if (index !== undefined && index >= 0) focusNode(refs, index, setFocused, paint);
}

function focusNode(
  refs: GraphStateRefs,
  next: number,
  setFocused: (node: GraphNode | null) => void,
  paint: () => void,
): void {
  refs.focus.current = next;
  const n = refs.sim.current?.nodes[next];
  setFocused(n?.memory ?? null);
  panToFocusedNode(n, refs);
  if (!refs.props.current.motion) paint();
}

export function handleCanvasBlur(
  refs: GraphStateRefs,
  setFocused: (node: GraphNode | null) => void,
  paint: () => void,
): void {
  refs.focus.current = -1;
  setFocused(null);
  if (!refs.props.current.motion) paint();
}
