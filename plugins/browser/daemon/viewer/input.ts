// Viewer input queue, control-epoch gating, pointer/keyboard/touch dispatch, and held-input release.

import type { CDPSession, Page } from "playwright-core";
import type { BrowserSession } from "../actions.js";
import {
  clipCodePoints,
  VIEWER_TEXT_MAX_CHARS,
  type ViewerIn,
  type ViewerOut,
  type ViewerPageInput,
} from "../protocol.js";
import type { Clock, DaemonState } from "../state.js";
import { ViewerCursorTracker } from "./cursor.js";
import { type PageInputDispatch, point } from "./types.js";

export interface InputControllerDeps {
  browser: BrowserSession;
  state: DaemonState;
  clock: Clock;
  isClosed(): boolean;
  attachedPage(): Page | undefined;
  shownPage(): Page | undefined;
  viewport(): { width: number; height: number };
  inputTarget(frameSeq: number): Page | undefined;
  concern(tabId: string | undefined): void;
  send(m: ViewerOut): void;
}

/**
 * Serializes user-controlled input for one viewer, coalesces pointer moves, tracks held keys and
 * buttons for clean release on handback/close, and delegates cursor lookups off the input chain.
 */
export class ViewerInputController {
  private inputChain: Promise<void> = Promise.resolve();
  /** Bumped on close and hand back: input queued before it is dropped, not replayed. */
  private inputGen = 0;
  /**
   * The newest pointer position not yet applied, while a move for it waits on the input chain:
   * later moves replace it (the newest wins) instead of queueing behind it.
   */
  private moveSlot: { x: number; y: number; frameSeq: number } | undefined;
  /**
   * Keys and buttons this viewer pressed and has not released: released for the agent when
   * control returns to it or the viewer ends, whatever reached the page of the person's input.
   */
  private readonly heldKeys = new Map<string, Page>();
  private readonly heldButtons = new Map<"left" | "right", Page>();
  private readonly cursor: ViewerCursorTracker;

  constructor(private readonly deps: InputControllerDeps) {
    this.cursor = new ViewerCursorTracker({
      browser: deps.browser,
      clock: deps.clock,
      isDriving: () => this.driving,
      controlEpoch: () => this.inputGen,
      attachedPage: () => deps.attachedPage(),
      shownPage: () => deps.shownPage(),
      send: (m) => deps.send(m),
    });
  }

  get controlEpoch(): number {
    return this.inputGen;
  }

  /** Whether input this viewer applied should stay applied (still in control, not closed). */
  get driving(): boolean {
    return !this.deps.isClosed() && this.deps.state.control === "user";
  }

  attachCursor(page: Page, cdp: CDPSession): void {
    this.cursor.attach(page, cdp);
  }

  detachCursor(): void {
    this.cursor.detach();
  }

  onControlChanged(control: "agent" | "user"): void {
    this.inputGen++;
    this.moveSlot = undefined;
    this.cursor.reset();
    if (control === "agent") this.releaseInput();
  }

  onShownChanged(): void {
    this.cursor.reset();
    this.moveSlot = undefined;
    this.releaseInput();
  }

  onCloseStart(): void {
    this.inputGen++;
    this.cursor.clearPoint();
    this.moveSlot = undefined;
  }

  /**
   * Runs viewer input in arrival order, apart from the screencast chain, and only while the person
   * holds control: input from a viewer in the watch state (the agent drives) is dropped, both when
   * it arrives and when its turn comes.
   */
  enqueue(fn: () => Promise<void>, onDropped?: () => void): void {
    if (this.deps.state.control !== "user") return;
    // a later move starts a new slot: it must not jump ahead of this input
    this.moveSlot = undefined;
    const gen = this.inputGen;
    const guarded = async () => {
      if (!this.deps.isClosed() && gen === this.inputGen && this.deps.state.control === "user")
        await fn();
      else if (!this.deps.isClosed()) onDropped?.();
    };
    const run = this.inputChain.then(guarded, guarded);
    this.inputChain = run.catch(() => undefined);
  }

  handleMouse(m: Extract<ViewerIn, { t: "mouse" }>): void {
    if (m.kind === "move") this.move(m);
    else this.pageInput(m, (dispatch) => this.dispatchMouse(m, dispatch));
  }

  handleKey(m: Extract<ViewerIn, { t: "key" }>): void {
    this.pageInput(m, (dispatch) => this.dispatchKey(m, dispatch));
  }

  handleTouch(m: Extract<ViewerIn, { t: "touch" }>): void {
    this.pageInput(m, (dispatch) => this.dispatchTouch(m, dispatch));
  }

  /**
   * Releases the keys and buttons this viewer still holds (straight, not on the input chain and
   * not through the control gate): the agent must not inherit a held Shift or a drag.
   */
  async releaseHeld(): Promise<void> {
    if (this.heldKeys.size === 0 && this.heldButtons.size === 0) return;
    const keys = [...this.heldKeys];
    const buttons = [...this.heldButtons];
    this.heldKeys.clear();
    this.heldButtons.clear();
    // each on the tab where it was pressed (the person may have switched tabs meanwhile)
    for (const [key, page] of keys) await page.keyboard.up(key).catch(() => undefined);
    for (const [button, page] of buttons) {
      // off the page first (outside the viewport: no element there): the release must not
      // complete the person's click for the agent
      await page.mouse.move(-1, -1).catch(() => undefined);
      await page.mouse.up({ button }).catch(() => undefined);
    }
  }

  /** Let go of old input before this viewer begins dispatching new input. */
  releaseInput(): void {
    const release = this.releaseHeld();
    this.inputChain = Promise.all([this.inputChain, release]).then(() => {});
  }

  private inputResult(m: ViewerPageInput, status: "dispatched" | "dropped"): void {
    if (status === "dispatched" && m.t === "mouse" && m.kind === "move") return;
    this.deps.send({ t: "input-result", input: m.t, kind: m.kind, status });
  }

  private pageInput(
    m: ViewerPageInput & { frameSeq: number; controlEpoch: number },
    fn: (dispatch: PageInputDispatch) => Promise<void>,
  ): void {
    const page = this.deps.inputTarget(m.frameSeq);
    const drop = () => this.inputResult(m, "dropped");
    if (!this.driving || page === undefined || m.controlEpoch !== this.inputGen) {
      drop();
      return;
    }
    const epoch = this.inputGen;
    const current = () =>
      this.driving && epoch === this.inputGen && this.deps.inputTarget(m.frameSeq) === page;
    this.enqueue(async () => {
      if (!current()) {
        drop();
        return;
      }
      let dispatched = false;
      let local = false;
      try {
        await fn({
          page,
          epoch,
          current,
          markDispatched: () => {
            dispatched = true;
          },
          markLocal: () => {
            local = true;
          },
        });
      } finally {
        if (!local) this.inputResult(m, dispatched ? "dispatched" : "dropped");
      }
    }, drop);
  }

  /** A pointer move: coalesced while one waits (the newest position wins), then the cursor. */
  private move(m: Extract<ViewerIn, { t: "mouse" }>): void {
    const target = this.deps.inputTarget(m.frameSeq);
    if (!this.driving || target === undefined || m.controlEpoch !== this.inputGen) {
      this.inputResult(m, "dropped");
      return;
    }
    const p = point(m, this.deps.viewport());
    if (p === null) return;
    if (this.moveSlot !== undefined && this.deps.inputTarget(this.moveSlot.frameSeq) === target) {
      this.moveSlot.x = p.x;
      this.moveSlot.y = p.y;
      return;
    }
    const slot = { ...p, frameSeq: m.frameSeq };
    this.pageInput(m, async ({ page, current, epoch, markDispatched }) => {
      if (this.moveSlot === slot) this.moveSlot = undefined;
      markDispatched();
      await page.mouse.move(slot.x, slot.y);
      if (current()) this.cursor.want(page, slot.x, slot.y, epoch);
    });
    // An ordinary input clears the slot. Later moves cannot jump ahead of that input.
    this.moveSlot = slot;
  }

  private async dispatchMouse(
    m: Extract<ViewerIn, { t: "mouse" }>,
    { page, current, epoch, markDispatched }: PageInputDispatch,
  ): Promise<void> {
    const p = point(m, this.deps.viewport());
    if (p === null) return;
    const { x, y } = p;
    const button = m.button === "right" ? "right" : "left";
    if (m.kind === "up" && this.heldButtons.get(button) !== page) return;
    this.deps.concern(this.deps.browser.tabIdOf(page));
    await page.mouse.move(x, y);
    if (!current()) return;
    if (m.kind === "down") {
      markDispatched();
      await page.mouse.down({ button });
      if (current()) this.heldButtons.set(button, page);
      else {
        await page.mouse.move(-1, -1).catch(() => undefined);
        await page.mouse.up({ button });
      }
      return;
    }
    if (m.kind === "up") {
      this.heldButtons.delete(button);
      markDispatched();
      await page.mouse.up({ button });
    } else if (m.kind === "wheel") {
      markDispatched();
      await page.mouse.wheel(Number(m.dx) || 0, Number(m.dy) || 0);
    }
    if (current()) this.cursor.want(page, x, y, epoch);
  }

  private async dispatchKey(
    m: Extract<ViewerIn, { t: "key" }>,
    { page, current, markDispatched }: PageInputDispatch,
  ): Promise<void> {
    if (m.kind === "up" && this.heldKeys.get(m.key) !== page) return;
    this.deps.concern(this.deps.browser.tabIdOf(page));
    if (m.kind === "char") {
      const text = m.text ?? m.key;
      if (typeof text === "string" && text !== "") {
        markDispatched();
        await page.keyboard.insertText(clipCodePoints(text, VIEWER_TEXT_MAX_CHARS));
      }
    } else if (m.kind === "down") {
      markDispatched();
      await page.keyboard.down(m.key);
      if (current()) this.heldKeys.set(m.key, page);
      else await page.keyboard.up(m.key);
    } else if (m.kind === "up") {
      this.heldKeys.delete(m.key);
      markDispatched();
      await page.keyboard.up(m.key);
    }
  }

  private async dispatchTouch(
    m: Extract<ViewerIn, { t: "touch" }>,
    { page, current, markDispatched, markLocal }: PageInputDispatch,
  ): Promise<void> {
    this.deps.concern(this.deps.browser.tabIdOf(page));
    const vp = this.deps.browser.viewportFor(page);
    const points: { id: number; x: number; y: number }[] = [];
    for (const q of Array.isArray(m.points) ? m.points.slice(0, 10) : []) {
      const at = point(q, vp);
      const id = Number(q?.id);
      if (at !== null && Number.isFinite(id)) points.push({ id, ...at });
    }
    const kind = m.kind;
    if (kind !== "start" && kind !== "move" && kind !== "end" && kind !== "cancel") return;
    const result = await this.deps.browser.touch(page, kind, points, current, markDispatched);
    if (result === "local") markLocal();
  }
}
