// CDP screencast attachment, frame pacing, quality adaptation, ping/pong, and transport drain.

import type { CDPSession, Page } from "playwright-core";
import { type BrowserSession, jpegSize } from "../actions.js";
import {
  encodeFrame,
  FRAME_HEADER_BYTES,
  VIEWER_MAX_FPS,
  VIEWER_UNACKED_FRAMES,
  VIEWPORT,
  VIEWPORT_PROFILES,
  type ViewerOut,
} from "../protocol.js";
import type { Clock } from "../state.js";
import { FramePacer, FrameQuality } from "../viewer-pacing.js";
import {
  clampDim,
  ENCODE_MAX_INTERVAL_MS,
  FIRST_FRAME_MS,
  fitViewerMessage,
  RESTART_MIN_MS,
  type ScreencastFrame,
  VIEWER_PING_MS,
  type ViewerTransport,
} from "./types.js";

export interface ScreencastDeps {
  browser: BrowserSession;
  transport: ViewerTransport;
  clock: Clock;
  frameMaxBytes: number;
  isClosed(): boolean;
  shownPage(): Page | undefined;
  viewport(): { width: number; height: number };
  onAttach(page: Page, cdp: CDPSession): void;
  onDetach(): void;
  onReleaseInput(): void;
}

/**
 * Manages the CDP screencast session for a viewer, pacing outbound frames by acks and transport
 * backpressure, adapting quality/scale, and measuring path RTT via ping/pong.
 */
export class ViewerScreencast {
  private maxWidth: number = VIEWPORT.width;
  private maxHeight: number = VIEWPORT.height;
  private readonly pacer = new FramePacer({
    maxFps: VIEWER_MAX_FPS,
    maxUnacked: VIEWER_UNACKED_FRAMES,
  });
  /** Quality and scale: lowered while frames are slow on the link or over the message cap. */
  private readonly frameQuality = new FrameQuality();
  private lastRestartAt = Number.NEGATIVE_INFINITY;
  private page: Page | undefined;
  private cdp: CDPSession | undefined;
  /** Serializes attach / detach / restart. */
  private chain: Promise<unknown> = Promise.resolve();
  /** Sequence boundary for the current attachment. A click must refer to one of its frames. */
  private firstTargetFrame: number | undefined;
  private seq = 0;
  /**
   * The newest screencast frame waiting for room (viewer acks, transport, rate cap). A newer one
   * replaces it: a frame is never queued behind a stale one.
   */
  private pending: { cdp: CDPSession; jpeg: Buffer; width: number; height: number } | undefined;
  /** Chromium frames received but not acked to Chromium yet (it encodes the next after an ack). */
  private encodeAck: { cdp: CDPSession; sessionId: number } | undefined;
  private encodeTimer: unknown;
  private lastEncodeAckAt = Number.NEGATIVE_INFINITY;
  private pumpTimer: unknown;
  private pingTimer: unknown;
  private pingSeq = 0;
  private readonly pingsSent = new Map<number, number>();
  private draining = false;
  /** The viewport the screencast was started for (a profile switch restarts it). */
  private streamedViewport = "";

  constructor(private readonly deps: ScreencastDeps) {}

  get attachedPage(): Page | undefined {
    return this.page;
  }

  setSize(w: unknown, h: unknown): void {
    this.maxWidth = clampDim(w, VIEWPORT.width);
    // a portrait phone viewport is taller than the desktop one
    this.maxHeight = clampDim(h, Math.max(VIEWPORT.height, VIEWPORT_PROFILES.phone.height));
  }

  resize(w: unknown, h: unknown): void {
    this.firstTargetFrame = undefined;
    this.deps.onReleaseInput();
    this.setSize(w, h);
    void this.serial(async () => {
      await this.detach();
      await this.attach();
    });
  }

  clearTargetFrame(): void {
    this.firstTargetFrame = undefined;
  }

  /** Returns the attached page if `frameSeq` belongs to the current attachment of the shown page. */
  inputTarget(frameSeq: number): Page | undefined {
    const page = this.page;
    if (
      page === undefined ||
      page.isClosed() ||
      page !== this.deps.shownPage() ||
      this.firstTargetFrame === undefined ||
      !Number.isSafeInteger(frameSeq) ||
      frameSeq < this.firstTargetFrame ||
      frameSeq > this.seq
    )
      return undefined;
    return page;
  }

  /** Sends a JSON message at once: it never waits behind a held frame. */
  send(raw: ViewerOut): void {
    if (this.deps.isClosed()) return;
    const m = fitViewerMessage(raw, this.deps.frameMaxBytes);
    if (m === null) return;
    if (!this.deps.transport.send(m)) this.awaitDrain();
  }

  startPing(): void {
    this.ping();
  }

  onFrameAck(seq: unknown): void {
    if (typeof seq === "number") this.onAck(Math.min(seq, this.seq));
    this.pump();
  }

  onPong(id: unknown): void {
    if (typeof id !== "number") return;
    const sentAt = this.pingsSent.get(id);
    if (sentAt !== undefined) {
      this.pingsSent.delete(id);
      this.pacer.pinged(this.deps.clock.now() - sentAt);
    }
  }

  /** Re-attaches the screencast whenever the shown tab or viewport profile changes. */
  syncAttachment(viewport: { width: number; height: number }, hasShown: boolean): void {
    const vpKey = `${viewport.width}x${viewport.height}`;
    if (
      this.deps.shownPage() === this.page &&
      vpKey === this.streamedViewport &&
      (this.firstTargetFrame !== undefined || !hasShown)
    )
      return;
    if (this.firstTargetFrame !== undefined) this.deps.onReleaseInput();
    this.firstTargetFrame = undefined;
    void this.serial(async () => {
      const vp = this.deps.viewport();
      const key = `${vp.width}x${vp.height}`;
      if (
        this.deps.shownPage() === this.page &&
        key === this.streamedViewport &&
        this.firstTargetFrame !== undefined
      )
        return;
      await this.detach();
      await this.attach();
    });
  }

  cancelTimers(): void {
    for (const t of [this.pumpTimer, this.pingTimer, this.encodeTimer])
      if (t !== undefined) this.deps.clock.cancel(t);
  }

  closeDetach(): Promise<void> {
    return this.serial(() => this.detach());
  }

  private get scale(): number {
    const vp = this.deps.viewport();
    return (
      Math.min(1, this.maxWidth / vp.width, this.maxHeight / vp.height) * this.frameQuality.shrink
    );
  }

  /** Room for the JPEG in one frame message. */
  private get jpegBudget(): number {
    return this.deps.frameMaxBytes - FRAME_HEADER_BYTES;
  }

  /** Pings the viewer every VIEWER_PING_MS (its pong measures the path, see the pacing). */
  private ping(): void {
    if (this.deps.isClosed()) return;
    const id = ++this.pingSeq;
    this.pingsSent.set(id, this.deps.clock.now());
    // a viewer that never answers keeps only the newest few
    for (const old of this.pingsSent.keys()) if (old < id - 4) this.pingsSent.delete(old);
    this.send({ t: "ping", id });
    this.pingTimer = this.deps.clock.schedule(() => this.ping(), VIEWER_PING_MS);
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run.catch(() => undefined);
  }

  private awaitDrain(): void {
    if (this.draining) return;
    this.draining = true;
    this.deps.transport.whenDrained().then(() => {
      this.draining = false;
      this.pump();
    });
  }

  private async attach(): Promise<void> {
    if (this.deps.isClosed()) return;
    // the tree owns no tab: no frames (the panel shows its empty state)
    const page = this.deps.shownPage();
    if (page === undefined) return;
    const vp = this.deps.viewport();
    this.streamedViewport = `${vp.width}x${vp.height}`;
    const cdp = await this.deps.browser.context.newCDPSession(page);
    if (this.deps.isClosed() || page !== this.deps.shownPage()) {
      await cdp.detach().catch(() => undefined);
      return;
    }
    this.page = page;
    this.cdp = cdp;
    this.firstTargetFrame = this.seq + 1;
    cdp.on("Page.screencastFrame", (f: ScreencastFrame) => this.onFrame(cdp, f));
    this.deps.onAttach(page, cdp);
    // Screencast is silent on a static page: the first frame is a screenshot. A page a JS dialog
    // holds never answers a capture: bounded, the screencast starts anyway.
    let timer: unknown;
    const first = await Promise.race([
      this.deps.browser
        .capture(page, { maxBytes: this.jpegBudget, maxScale: this.scale })
        .catch(() => null),
      new Promise<null>((r) => {
        timer = this.deps.clock.schedule(() => r(null), FIRST_FRAME_MS);
      }),
    ]);
    this.deps.clock.cancel(timer);
    if (first !== null && this.cdp === cdp) {
      // like any frame: it waits for room (the transport, the pacer), the newest wins
      this.pending = {
        cdp,
        jpeg: Buffer.from(first.data, "base64"),
        width: first.width,
        height: first.height,
      };
      this.pump();
    }
    await this.startScreencast(cdp);
  }

  private async startScreencast(cdp: CDPSession): Promise<void> {
    if (this.deps.isClosed() || this.cdp !== cdp) return;
    const vp = this.deps.viewport();
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: this.frameQuality.quality,
      maxWidth: Math.max(16, Math.floor(vp.width * this.scale)),
      maxHeight: Math.max(16, Math.floor(vp.height * this.scale)),
      everyNthFrame: 1,
    });
  }

  private async detach(): Promise<void> {
    const cdp = this.cdp;
    this.cdp = undefined;
    this.page = undefined;
    this.firstTargetFrame = undefined;
    this.pending = undefined;
    this.encodeAck = undefined;
    this.deps.onDetach();
    if (cdp === undefined) return;
    await cdp.send("Page.stopScreencast").catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }

  private sendFrame(jpeg: Uint8Array, width: number, height: number): void {
    this.seq++;
    this.pacer.sent(this.seq, this.deps.clock.now());
    if (!this.deps.transport.sendFrame(encodeFrame({ seq: this.seq, width, height, jpeg })))
      this.awaitDrain();
  }

  /** The viewer acked frames up to `seq`: the link time adapts quality and scale. */
  private onAck(seq: number): void {
    const sample = this.pacer.acked(seq, this.deps.clock.now());
    if (sample === undefined) return;
    if (this.deps.clock.now() - this.lastRestartAt < RESTART_MIN_MS) return;
    if (this.frameQuality.observe(this.pacer.linkMs ?? sample)) this.restart();
  }

  /** Restarts the screencast at the current quality and scale. */
  private restart(): void {
    const cdp = this.cdp;
    if (cdp === undefined) return;
    this.lastRestartAt = this.deps.clock.now();
    this.pacer.reset();
    void this.serial(async () => {
      if (this.cdp !== cdp) return;
      await cdp.send("Page.stopScreencast").catch(() => undefined);
      this.pending = undefined;
      this.encodeAck = undefined;
      await this.startScreencast(cdp);
    });
  }

  private onFrame(cdp: CDPSession, f: ScreencastFrame): void {
    if (this.deps.isClosed() || this.cdp !== cdp) return;
    const bytes = Buffer.from(f.data, "base64");
    if (bytes.length > this.jpegBudget) {
      // Too big for one message: drop it and continue smaller.
      cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => undefined);
      if (this.frameQuality.tooLarge()) this.restart();
      return;
    }
    const { width, height } = jpegSize(bytes);
    // the newest frame wins: one still waiting is replaced, never sent after this one
    this.pending = { cdp, jpeg: bytes, width, height };
    this.encodeAck = { cdp, sessionId: f.sessionId };
    this.pump();
    this.scheduleEncodeAck();
  }

  /**
   * Lets Chromium encode its next frame (screencastFrameAck): at most at the viewer's frame rate
   * while frames flow, and while one waits for the viewer only every ENCODE_MAX_INTERVAL_MS, so
   * the frame sent when room comes is a recent one without encoding frames nobody gets.
   */
  private scheduleEncodeAck(): void {
    if (this.encodeTimer !== undefined) this.deps.clock.cancel(this.encodeTimer);
    this.encodeTimer = undefined;
    const ack = this.encodeAck;
    if (ack === undefined || this.deps.isClosed()) return;
    const gap = this.pending === undefined ? 1000 / VIEWER_MAX_FPS : ENCODE_MAX_INTERVAL_MS;
    const wait = this.lastEncodeAckAt + gap - this.deps.clock.now();
    if (wait > 0) {
      this.encodeTimer = this.deps.clock.schedule(() => {
        this.encodeTimer = undefined;
        this.scheduleEncodeAck();
      }, wait);
      return;
    }
    this.encodeAck = undefined;
    if (this.cdp !== ack.cdp) return;
    this.lastEncodeAckAt = this.deps.clock.now();
    ack.cdp.send("Page.screencastFrameAck", { sessionId: ack.sessionId }).catch(() => undefined);
  }

  /**
   * Sends the newest screencast frame once the pacer allows (viewer acks, link time, rate cap)
   * and the transport is not backed up.
   */
  private pump(): void {
    const pending = this.pending;
    if (pending === undefined || this.deps.isClosed() || this.draining) return;
    const d = this.pacer.decide(this.deps.clock.now());
    if (!d.ok) {
      if (d.waitMs !== undefined && this.pumpTimer === undefined) {
        this.pumpTimer = this.deps.clock.schedule(() => {
          this.pumpTimer = undefined;
          this.pump();
        }, d.waitMs);
      }
      return;
    }
    this.pending = undefined;
    if (this.cdp !== pending.cdp || this.firstTargetFrame === undefined) return;
    this.sendFrame(pending.jpeg, pending.width, pending.height);
    // the frame left: Chromium may encode the next one at the frame rate again
    this.scheduleEncodeAck();
  }
}
