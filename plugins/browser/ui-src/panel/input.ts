// The panel's takeover input (browser use spec §8): what makes driving the remote browser feel
// local. Kept apart from the panel's layout so a restyle of the panel does not touch it.
// - Pointer: down / up / wheel at once; moves coalesced to the newest position at most every
//   MOVE_EVERY_MS (hover effects, menus and tooltips render in the stream); a drag keeps reporting
//   outside the picture until the button is released.
// - Cursor: the daemon answers the page's cursor under the pointer; the picture shows it.
// - Press indicator: shown at the pointer on mousedown, before any frame comes back.
// - Keys and text: a visually hidden textarea holds the focus, so the IME (Chinese input) composes
//   there and paste works: keys go as `down` / `up`, composed and pasted text as `char`. On a
//   touch screen `keyboard()` focuses it to raise the soft keyboard; its text goes as `char` and
//   its delete and line break (which carry no usable key) as Backspace and Enter.
// - Touch: one-finger and multi-finger touches go as `touch` messages in viewport coordinates
//   (the daemon dispatches them, or turns a tap into a click and a pan into a scroll); the
//   browser's own mouse emulation of a touch is suppressed.
// Nothing here acts in the watch state: `interactive()` gates every event.
import {
  clipCodePoints,
  toViewerCursor,
  VIEWER_TEXT_MAX_CHARS,
  type ViewerCursor,
  type ViewerPageInput,
} from "../../daemon/protocol.js";

/** The newest pointer position is sent at most this often while it moves. */
export const MOVE_EVERY_MS = 33;
/** The press indicator stays at most this long when no frame comes back. */
export const PRESS_MAX_MS = 1000;

export interface InputOptions {
  window: Window & typeof globalThis;
  /** The picture: pointer events land here. */
  view: HTMLElement;
  /** The picture's container: the input sink and the press indicator live in it. */
  stage: HTMLElement;
  send(m: ViewerPageInput, frameSeq?: number): void;
  frameSeq(): number | undefined;
  /** Whether this panel drives the page now (the person holds control, not compact). */
  interactive(): boolean;
  /** Viewport coordinates of a client point over the picture (clamped to it). */
  toPage(clientX: number, clientY: number): { x: number; y: number };
  /** The accessible name of the input sink. */
  label: string;
}

export interface InputController {
  /** Interactivity may have changed: cursor, focus and indicator follow. */
  sync(): void;
  /** Discards gestures and the cursor associated with a previous attachment or takeover. */
  reset(keepCursor?: boolean): void;
  /** A frame was drawn: a press indicator from before it can go. */
  frame(): void;
  /** The page's cursor under the pointer (from the daemon). */
  cursor(value: unknown): void;
  /** Moves the keyboard focus to the input (takeover). */
  focus(): void;
  /** Raises the soft keyboard (focuses the input sink on a touch screen). */
  keyboard(): void;
  /** The element that holds the keyboard focus while driving. */
  readonly sink: HTMLTextAreaElement;
}

const isTouch = (e: PointerEvent) => e.pointerType === "touch";
const isComposingKey = (e: KeyboardEvent) =>
  e.isComposing || e.key === "Process" || e.keyCode === 229;
/** Cmd/Ctrl+V: the browser's paste event carries the text (a key would paste nothing). */
const isPasteShortcut = (e: KeyboardEvent) =>
  (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "v";

function createInputSink(doc: Document, stage: HTMLElement, label: string): HTMLTextAreaElement {
  const sink = doc.createElement("textarea");
  sink.id = "input-sink";
  sink.setAttribute("aria-label", label);
  sink.setAttribute("autocomplete", "off");
  sink.setAttribute("autocapitalize", "off");
  sink.setAttribute("autocorrect", "off");
  sink.spellcheck = false;
  sink.tabIndex = -1;
  // invisible but focusable, where the IME can anchor its candidate window (at the pointer)
  Object.assign(sink.style, {
    position: "absolute",
    left: "0px",
    top: "0px",
    width: "1px",
    height: "1px",
    padding: "0",
    border: "0",
    margin: "0",
    opacity: "0",
    resize: "none",
    overflow: "hidden",
    pointerEvents: "none",
    whiteSpace: "pre",
  } satisfies Partial<CSSStyleDeclaration>);
  stage.appendChild(sink);
  return sink;
}

function createPressIndicator(doc: Document, stage: HTMLElement): HTMLDivElement {
  const press = doc.createElement("div");
  press.id = "press";
  press.hidden = true;
  press.setAttribute("aria-hidden", "true");
  Object.assign(press.style, {
    position: "absolute",
    width: "18px",
    height: "18px",
    margin: "-9px 0 0 -9px",
    borderRadius: "50%",
    border: "2px solid var(--cb-accent, Highlight)",
    pointerEvents: "none",
  } satisfies Partial<CSSStyleDeclaration>);
  stage.appendChild(press);
  return press;
}

class PanelInput {
  readonly sink: HTMLTextAreaElement;
  private readonly press: HTMLDivElement;
  private readonly doc: Document;
  private pressTimer: ReturnType<typeof setTimeout> | undefined;
  /** The indicator waits for the first frame after the button was released. */
  private pressReleased = false;
  private currentCursor: ViewerCursor = "default";
  /** focus() came before control did (a takeover on its way): focus again once it arrives. */
  private focusWanted = false;
  /** The button held down in the picture (a drag reports until it is released). */
  private readonly held = new Map<"left" | "right", { frameSeq: number | undefined }>();
  /** Keys sent down and not up yet: released when the panel loses the window or the focus. */
  private readonly downKeys = new Map<string, { key: string; code: string; frameSeq: number }>();
  /** The touches on the picture now, by pointer id, in viewport coordinates. */
  private readonly touches = new Map<number, { x: number; y: number }>();
  private lastPointer = { x: 0, y: 0 };
  private moveTimer: ReturnType<typeof setTimeout> | undefined;
  private nextMove: { x: number; y: number; frameSeq: number } | null = null;

  constructor(private readonly opts: InputOptions) {
    this.doc = opts.window.document;
    this.sink = createInputSink(this.doc, opts.stage, opts.label);
    this.press = createPressIndicator(this.doc, opts.stage);
    this.bindPointerEvents();
    this.bindTouchEvents();
    this.bindKeyboardEvents();
  }

  private inStage(clientX: number, clientY: number) {
    const r = this.opts.stage.getBoundingClientRect();
    return { left: clientX - r.left, top: clientY - r.top };
  }

  private placeSink(clientX: number, clientY: number): void {
    const p = this.inStage(clientX, clientY);
    this.sink.style.left = `${Math.round(p.left)}px`;
    this.sink.style.top = `${Math.round(p.top)}px`;
  }

  private showPress(clientX: number, clientY: number): void {
    const p = this.inStage(clientX, clientY);
    this.press.style.left = `${Math.round(p.left)}px`;
    this.press.style.top = `${Math.round(p.top)}px`;
    this.press.setAttribute("data-state", "down");
    this.press.hidden = false;
    this.pressReleased = false;
    if (this.pressTimer !== undefined) clearTimeout(this.pressTimer);
    this.pressTimer = setTimeout(this.hidePress, PRESS_MAX_MS);
  }

  private hidePress = (): void => {
    if (this.pressTimer !== undefined) clearTimeout(this.pressTimer);
    this.pressTimer = undefined;
    this.press.hidden = true;
    this.press.removeAttribute("data-state");
    this.pressReleased = false;
  };

  private applyCursor(): void {
    this.opts.view.style.cursor = this.opts.interactive() ? this.currentCursor : "default";
    // the page gets the touches while the person drives (no scroll or zoom of the panel)
    this.opts.view.style.touchAction = this.opts.interactive() ? "none" : "";
  }

  /** Sends the newest position now, then at most every MOVE_EVERY_MS while it keeps moving. */
  private queueMove(p: { x: number; y: number }): void {
    const frameSeq = this.opts.frameSeq();
    if (frameSeq === undefined) return;
    this.nextMove = { ...p, frameSeq };
    if (this.moveTimer !== undefined) return;
    this.flushMove();
  }

  private flushMove = (): void => {
    const p = this.nextMove;
    this.nextMove = null;
    if (p === null) {
      this.moveTimer = undefined;
      return;
    }
    if (this.opts.interactive()) {
      this.opts.send({ t: "mouse", kind: "move", x: p.x, y: p.y }, p.frameSeq);
    }
    this.moveTimer = setTimeout(this.flushMove, MOVE_EVERY_MS);
  };

  /** A position that waits is sent before a button or wheel event (they carry their own too). */
  private dropMove(): void {
    this.nextMove = null;
  }

  private onMouseDown = (e: MouseEvent): void => {
    if (!this.opts.interactive()) return;
    // keep the focus in the sink (the canvas would take it), so keys and the IME reach the page
    e.preventDefault();
    if (e.button !== 0 && e.button !== 2) return;
    const button = e.button === 2 ? "right" : "left";
    const frameSeq = this.opts.frameSeq();
    this.held.set(button, { frameSeq });
    this.dropMove();
    this.placeSink(e.clientX, e.clientY);
    this.sink.focus();
    this.showPress(e.clientX, e.clientY);
    this.lastPointer = this.opts.toPage(e.clientX, e.clientY);
    this.opts.send({ t: "mouse", kind: "down", ...this.lastPointer, button }, frameSeq);
  };

  private onMouseUp = (e: MouseEvent): void => {
    if (e.button !== 0 && e.button !== 2) return;
    const button = e.button === 2 ? "right" : "left";
    const initial = this.held.get(button);
    if (!initial) return;
    this.held.delete(button);
    if (!this.opts.interactive()) return;
    this.dropMove();
    this.press.setAttribute("data-state", "up");
    this.pressReleased = true;
    if (initial.frameSeq !== undefined) {
      this.opts.send(
        { t: "mouse", kind: "up", ...this.opts.toPage(e.clientX, e.clientY), button },
        initial.frameSeq,
      );
    }
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (!this.opts.interactive()) return;
    this.lastPointer = this.opts.toPage(e.clientX, e.clientY);
    this.queueMove(this.lastPointer);
  };

  private onWindowMouseMove = (e: MouseEvent): void => {
    // outside the picture only while dragging
    if (this.held.size > 0 && e.target !== this.opts.view) this.onMouseMove(e);
  };

  private onWheel = (e: WheelEvent): void => {
    if (!this.opts.interactive()) return;
    e.preventDefault();
    this.dropMove();
    this.opts.send({
      t: "mouse",
      kind: "wheel",
      ...this.opts.toPage(e.clientX, e.clientY),
      dx: e.deltaX,
      dy: e.deltaY,
    });
  };

  private bindPointerEvents(): void {
    const { view, window: win } = this.opts;
    view.addEventListener("mousedown", this.onMouseDown);
    // the release counts wherever it happens (a drag that leaves the picture)
    win.addEventListener("mouseup", this.onMouseUp);
    view.addEventListener("mousemove", this.onMouseMove);
    win.addEventListener("mousemove", this.onWindowMouseMove);
    view.addEventListener("wheel", this.onWheel, { passive: false });
    view.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  private touchPoints() {
    return [...this.touches].map(([id, p]) => ({ id, x: p.x, y: p.y }));
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (!isTouch(e) || !this.opts.interactive()) return;
    // no mouse events emulated from this touch (they would click twice)
    e.preventDefault();
    this.touches.set(e.pointerId, this.opts.toPage(e.clientX, e.clientY));
    this.opts.send({ t: "touch", kind: "start", points: this.touchPoints() });
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!isTouch(e) || !this.touches.has(e.pointerId) || !this.opts.interactive()) return;
    e.preventDefault();
    this.touches.set(e.pointerId, this.opts.toPage(e.clientX, e.clientY));
    this.opts.send({ t: "touch", kind: "move", points: this.touchPoints() });
  };

  private onTouchEnd(kind: "end" | "cancel", e: PointerEvent): void {
    if (!isTouch(e) || !this.touches.has(e.pointerId)) return;
    this.touches.delete(e.pointerId);
    if (!this.opts.interactive()) return;
    this.opts.send({ t: "touch", kind, points: kind === "cancel" ? [] : this.touchPoints() });
  }

  private bindTouchEvents(): void {
    const { view, window: win } = this.opts;
    view.addEventListener("pointerdown", this.onPointerDown);
    view.addEventListener("pointermove", this.onPointerMove);
    win.addEventListener("pointerup", (e) => this.onTouchEnd("end", e));
    win.addEventListener("pointercancel", (e) => this.onTouchEnd("cancel", e));
  }

  private sendText(text: string): void {
    if (text === "") return;
    const t = clipCodePoints(text, VIEWER_TEXT_MAX_CHARS);
    this.opts.send({ t: "key", kind: "char", key: t, text: t });
  }

  /** A key a soft keyboard edit stands for, pressed and released. */
  private tapKey(key: "Backspace" | "Enter"): void {
    this.opts.send({ t: "key", kind: "down", key, code: key });
    this.opts.send({ t: "key", kind: "up", key, code: key });
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.opts.interactive() || e.key === "Escape" || isComposingKey(e) || isPasteShortcut(e))
      return;
    e.preventDefault();
    const id = e.code || e.key;
    const previous = this.downKeys.get(id);
    if (e.repeat && previous === undefined) return;
    const frameSeq = previous?.frameSeq ?? this.opts.frameSeq();
    const key = previous?.key ?? e.key;
    if (frameSeq !== undefined) this.downKeys.set(id, { key, code: e.code, frameSeq });
    this.opts.send({ t: "key", kind: "down", key, code: e.code }, frameSeq);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    if (!this.opts.interactive() || e.key === "Escape" || isComposingKey(e) || isPasteShortcut(e))
      return;
    e.preventDefault();
    const id = e.code || e.key;
    const initial = this.downKeys.get(id);
    if (!initial) return;
    this.downKeys.delete(id);
    this.opts.send(
      { t: "key", kind: "up", key: initial.key, code: initial.code },
      initial.frameSeq,
    );
  };

  /**
   * Lets go of what this panel holds down: a window switch or a hidden tab never delivers the
   * keyup or mouseup, and the page would keep Shift held or a drag going.
   */
  private releaseAll = (): void => {
    if (this.opts.interactive()) {
      for (const { key, code, frameSeq } of this.downKeys.values())
        this.opts.send({ t: "key", kind: "up", key, code }, frameSeq);
      for (const [button, { frameSeq }] of this.held) {
        if (frameSeq !== undefined)
          this.opts.send({ t: "mouse", kind: "up", ...this.lastPointer, button }, frameSeq);
      }
    }
    this.downKeys.clear();
    this.held.clear();
  };

  private onVisibilityChange = (): void => {
    if (this.doc.visibilityState === "hidden") this.releaseAll();
  };

  private onCompositionEnd = (e: CompositionEvent): void => {
    if (this.opts.interactive()) this.sendText(e.data ?? "");
    this.sink.value = "";
  };

  private onInput = (e: Event): void => {
    const ie = e as InputEvent;
    // composition text is sent once, at compositionend; other insertions (dictation, the emoji
    // picker) as they come
    if (ie.isComposing || (ie.inputType ?? "").includes("Composition")) return;
    if (this.opts.interactive()) {
      // a soft keyboard's delete and line break come as edits of the (always empty) field
      if (ie.inputType === "deleteContentBackward") this.tapKey("Backspace");
      else if (ie.inputType === "insertLineBreak" || ie.inputType === "insertParagraph")
        this.tapKey("Enter");
      else this.sendText(this.sink.value);
    }
    this.sink.value = "";
  };

  private onPaste = (e: ClipboardEvent): void => {
    e.preventDefault();
    if (!this.opts.interactive()) return;
    this.sendText(e.clipboardData?.getData("text/plain") ?? "");
  };

  private bindKeyboardEvents(): void {
    const win = this.opts.window;
    this.sink.addEventListener("keydown", this.onKeyDown);
    this.sink.addEventListener("keyup", this.onKeyUp);
    win.addEventListener("blur", this.releaseAll);
    this.sink.addEventListener("blur", this.releaseAll);
    this.doc.addEventListener("visibilitychange", this.onVisibilityChange);
    this.sink.addEventListener("compositionend", this.onCompositionEnd);
    this.sink.addEventListener("input", this.onInput);
    this.sink.addEventListener("paste", this.onPaste);
  }

  reset = (keepCursor = false): void => {
    this.held.clear();
    this.downKeys.clear();
    this.touches.clear();
    this.nextMove = null;
    if (!keepCursor) this.currentCursor = "default";
    this.hidePress();
    this.applyCursor();
  };

  sync = (): void => {
    this.applyCursor();
    if (!this.opts.interactive()) {
      this.held.clear();
      this.downKeys.clear();
      this.nextMove = null;
      this.hidePress();
      // keys typed now must not go into an invisible field
      if (this.doc.activeElement === this.sink) this.sink.blur();
      return;
    }
    // the takeover this panel asked for is in effect: the keys go to the page from now on
    if (this.focusWanted) {
      this.focusWanted = false;
      this.sink.focus();
    }
  };

  frame = (): void => {
    if (this.pressReleased) this.hidePress();
  };

  cursor = (value: unknown): void => {
    this.currentCursor = toViewerCursor(value);
    this.applyCursor();
  };

  focus = (): void => {
    this.focusWanted = !this.opts.interactive();
    this.sink.focus();
  };

  keyboard = (): void => {
    if (!this.opts.interactive()) return;
    this.sink.value = "";
    this.sink.focus();
  };
}

export function mountInput(opts: InputOptions): InputController {
  return new PanelInput(opts);
}
