import { useLocale } from "@capybara-hq/plugin-client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GraphEdge, GraphNode } from "../../page.js";
import {
  ALPHA_MIN,
  type Camera,
  fitCamera,
  layout,
  type Sim,
  settle,
  step,
  zoomAt,
} from "../graph.js";
import { COPY, relative, times } from "../i18n.js";
import { GraphControls, selectionPoint } from "../memory-controls.js";
import {
  type CanvasSize,
  type DragState,
  fitGraphCamera,
  type GraphInteractionProps,
  type GraphStateRefs,
  type GraphTip,
  handleCanvasBlur,
  handleCanvasFocus,
  handleCanvasKeyDown,
  handleCanvasPointerDown,
  handleCanvasPointerEnd,
  handleCanvasPointerLeave,
  handleCanvasPointerMove,
  paintGraphCanvas,
} from "./graph-interactions.js";
import { TypeDot } from "./primitives.js";

export interface GraphViewProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  agentLabel: string;
  motion: boolean;
  selectedId: string | null;
  highlight: ReadonlySet<string> | null;
  fitSignal: number;
  label: string;
  onOpen(id: string, trigger?: HTMLCanvasElement): void;
  onEscape(): void;
}

function GraphTooltip({ tip }: { tip: GraphTip }) {
  const { locale, t } = useLocale();
  return (
    <div className="cx-memory-tip" style={{ left: tip.x + 14, top: tip.y + 14 }} aria-hidden="true">
      <span className="cx-memory-tip-path">
        <TypeDot type={tip.node.type} />
        {tip.node.path}
      </span>
      <span className="cx-memory-tip-desc">{tip.node.description}</span>
      <span className="cx-memory-tip-meta">
        {t(COPY.recalled)} {t(times(tip.node.recalls))} · {t(COPY.lastRecalled)}{" "}
        {relative(tip.node.lastRecalledAt, locale)}
      </span>
    </div>
  );
}

/** Drives the requestAnimationFrame loop while motion is enabled. */
function useMotionLoop(motion: boolean, refs: GraphStateRefs, paint: (time?: number) => void) {
  useEffect(() => {
    if (!motion) return;
    let id = 0;
    const frame = (time: number) => {
      const sim = refs.sim.current;
      if (sim !== null && sim.alpha >= ALPHA_MIN) {
        step(sim);
        const { w, h } = refs.size.current;
        if (!refs.moved.current && w > 0 && h > 0) {
          const to = fitCamera(sim, w, h);
          const c = refs.cam.current;
          refs.cam.current = {
            x: c.x + (to.x - c.x) * 0.12,
            y: c.y + (to.y - c.y) * 0.12,
            k: c.k + (to.k - c.k) * 0.12,
          };
        }
      }
      paint(time);
      id = requestAnimationFrame(frame);
    };
    id = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(id);
  }, [motion, refs, paint]);
}

/** Keeps canvas backing size synced with its container and binds non-passive wheel zoom. */
function useCanvasViewport(
  wrapRef: { current: HTMLDivElement | null },
  canvasRef: { current: HTMLCanvasElement | null },
  refs: GraphStateRefs,
  fit: () => void,
  paint: () => void,
) {
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (wrap === null || canvas === null) return;
    const resize = () => {
      const dpr = Math.max(1, Math.min(3, globalThis.devicePixelRatio || 1));
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      refs.size.current = { w, h, dpr };
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      if (!refs.moved.current) fit();
      paint();
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [wrapRef, canvasRef, refs, fit, paint]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      refs.moved.current = true;
      refs.cam.current = zoomAt(
        refs.cam.current,
        e.clientX - rect.left,
        e.clientY - rect.top,
        Math.exp(-e.deltaY * 0.0015),
      );
      if (!refs.props.current.motion) paint();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [canvasRef, refs, paint]);
}

/** Syncs simulation layout, fit requests, and reduced-motion highlight repaints. */
function useGraphLayout(
  props: GraphViewProps,
  refs: GraphStateRefs,
  fit: () => void,
  paint: () => void,
) {
  const { nodes, edges, agentLabel, motion, fitSignal, selectedId, highlight } = props;

  // (re)build the layout when the data changes; nodes that stay keep their place
  useEffect(() => {
    const previous = refs.sim.current;
    const sim = layout({ nodes, edges, agentLabel }, { now: Date.now(), previous });
    if (!motion) settle(sim);
    refs.sim.current = sim;
    refs.hover.current = -1;
    refs.focus.current = -1;
    if (previous === null || !refs.moved.current) fit();
    if (!motion) paint();
  }, [nodes, edges, agentLabel, motion, refs, fit, paint]);

  // the fit button, and a new selection
  useEffect(() => {
    if (fitSignal === 0) return;
    refs.moved.current = false;
    fit();
    paint();
  }, [fitSignal, refs, fit, paint]);

  // redraw when what is highlighted changes (reduced motion has no loop to pick it up)
  useEffect(() => {
    void selectedId;
    void highlight;
    if (!motion) paint();
  }, [selectedId, highlight, motion, paint]);
}

/** The canvas: layout, simulation, drawing, pointer and keyboard. */
export function GraphView(props: GraphViewProps) {
  const touches = useRef(new Map<number, { sx: number; sy: number }>());
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simRef = useRef<Sim | null>(null);
  const camRef = useRef<Camera>({ x: 0, y: 0, k: 1 });
  const sizeRef = useRef<CanvasSize>({ w: 0, h: 0, dpr: 1 });
  const hoverRef = useRef(-1);
  const focusRef = useRef(-1);
  const movedRef = useRef(false);
  const dragRef = useRef<DragState | null>(null);
  const propsRef = useRef<GraphInteractionProps>(props);
  propsRef.current = props;

  const refs = useMemo<GraphStateRefs>(
    () => ({
      sim: simRef,
      cam: camRef,
      size: sizeRef,
      hover: hoverRef,
      focus: focusRef,
      moved: movedRef,
      drag: dragRef,
      touches,
      props: propsRef,
    }),
    [],
  );

  const [tip, setTip] = useState<GraphTip | null>(null);
  const [focused, setFocused] = useState<GraphNode | null>(null);

  const paint = useCallback((time = 0) => paintGraphCanvas(canvasRef.current, refs, time), [refs]);
  const fit = useCallback(() => fitGraphCamera(refs), [refs]);

  const resetCamera = useCallback(() => {
    movedRef.current = false;
    fit();
    paint();
  }, [fit, paint]);

  useGraphLayout(props, refs, fit, paint);
  useCanvasViewport(wrapRef, canvasRef, refs, fit, paint);
  useMotionLoop(props.motion, refs, paint);

  return (
    <div className="cx-memory-stage" ref={wrapRef} inert={props.highlight !== null}>
      <canvas
        ref={canvasRef}
        className="cx-memory-canvas"
        tabIndex={0}
        aria-label={props.label}
        onPointerDown={(e) => handleCanvasPointerDown(refs, e, setTip)}
        onPointerMove={(e) => handleCanvasPointerMove(refs, e, setTip, paint)}
        onPointerUp={(e) => handleCanvasPointerEnd(refs, e)}
        onPointerCancel={(e) => handleCanvasPointerEnd(refs, e)}
        onPointerLeave={() => handleCanvasPointerLeave(refs, setTip, paint)}
        onKeyDown={(e) => handleCanvasKeyDown(refs, e, setFocused, paint)}
        onFocus={() => handleCanvasFocus(refs, setFocused, paint)}
        onBlur={() => handleCanvasBlur(refs, setFocused, paint)}
      />
      <div className="cx-memory-sr cx-memory-live" aria-live="polite">
        {focused !== null ? `${focused.path} — ${focused.description}` : ""}
      </div>
      {tip !== null ? <GraphTooltip tip={tip} /> : null}
      {props.highlight === null ? (
        <GraphControls
          onFit={resetCamera}
          onZoom={(factor) => {
            const sim = simRef.current;
            if (!sim) return;
            const { w, h } = sizeRef.current;
            const c = camRef.current;
            const p = selectionPoint(sim, props.selectedId, c);
            const anchor =
              p && p.x >= 0 && p.x <= w && p.y >= 0 && p.y <= h ? p : { x: w / 2, y: h / 2 };
            movedRef.current = true;
            camRef.current = zoomAt(c, anchor.x, anchor.y, factor);
            paint();
          }}
        />
      ) : null}
    </div>
  );
}
