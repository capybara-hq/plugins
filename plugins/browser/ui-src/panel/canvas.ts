// Canvas sizing, letterboxing, frame decoding, drawing, and acking.
import type { ViewerFrame } from "../../daemon/protocol.js";
import { letterbox, MAX_DPR, type PanelContext, SIDE_MAX_WIDTH, STAGE_PAD } from "./context.js";

export interface CanvasHooks {
  resetInput(keepCursor?: boolean): void;
  renderLoading(): void;
  onFrameDrawn(): void;
}

export class PanelCanvas {
  private sentSize = "";

  constructor(
    private readonly ctx: PanelContext,
    private readonly hooks: CanvasHooks,
  ) {}

  layout(): { w: number; h: number } {
    const ctx = this.ctx;
    const st = ctx.stage.getBoundingClientRect();
    const box = letterbox(
      Math.max(0, Math.floor(st.width) - 2 * STAGE_PAD),
      Math.max(0, Math.floor(st.height) - 2 * STAGE_PAD),
      ctx.aspect(),
    );
    ctx.view.style.width = `${box.w}px`;
    ctx.view.style.height = `${box.h}px`;
    const dpr = ctx.win.devicePixelRatio || 1;
    const cap = ctx.control === "user" || ctx.full ? ctx.viewport.width : SIDE_MAX_WIDTH;
    const w = Math.max(1, Math.min(cap, Math.round(box.w * Math.min(dpr, MAX_DPR))));
    return { w, h: Math.max(1, Math.round(w / ctx.aspect())) };
  }

  /** The box changed (width, the host's new height, a strip shown or hidden). */
  onBoxChange(): void {
    if (this.ctx.sock === null || this.ctx.mode !== "live") return;
    const { w, h } = this.layout();
    if (this.sentSize !== `${w}x${h}`) this.sizeMessage("resize");
    this.draw();
  }

  /** Sends a resize if the current layout budget differs from the last sent size. */
  syncSize(): void {
    if (this.ctx.sock === null) return;
    const { w, h } = this.layout();
    if (`${w}x${h}` !== this.sentSize) this.sizeMessage("resize");
  }

  sizeMessage(kind: "hello" | "resize"): void {
    const { w, h } = this.layout();
    this.sentSize = `${w}x${h}`;
    if (kind === "resize") this.hooks.resetInput(true);
    this.ctx.send({ t: kind, maxWidth: w, maxHeight: h });
  }

  draw(): void {
    const ctx = this.ctx;
    if (ctx.image === null) return;
    const { w, h } = this.layout();
    if (ctx.view.width !== w || ctx.view.height !== h) {
      ctx.view.width = w;
      ctx.view.height = h;
    }
    const canvasCtx = ctx.view.getContext("2d");
    canvasCtx?.drawImage(ctx.image, 0, 0, w, h);
  }

  async onFrame(m: ViewerFrame): Promise<void> {
    const ctx = this.ctx;
    const connection = ctx.sock;
    // The tree's empty state shows no page (a frame of a previously shown tab is stale).
    if (!ctx.treeEmpty()) {
      try {
        const decoded = await ctx.decode(m.jpeg);
        if (
          connection === ctx.sock &&
          !ctx.treeEmpty() &&
          (ctx.displayedFrame === undefined || m.seq > ctx.displayedFrame)
        ) {
          const first = ctx.image === null;
          ctx.image = decoded;
          ctx.displayedFrame = m.seq;
          if (first) this.hooks.renderLoading();
          this.draw();
          this.hooks.onFrameDrawn();
        }
      } catch {
        // A frame that fails to decode is skipped; the ack below keeps the stream moving.
      }
    }
    if (connection === ctx.sock) ctx.send({ t: "frame-ack", seq: m.seq });
  }
}
