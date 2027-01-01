/**
 * Boot of the embed app: bridge -> theme -> watchdog -> renderer. The previewer id comes from the
 * shell's `<meta name="previewer">`; the file arrives over the message bridge after `init`.
 * No `resize` messages: the panel has a fixed height and the renderers scroll internally.
 */
import type { PreviewerId } from "../../src/previewers.js";
import { loadRenderer as defaultLoadRenderer } from "../renderers/index.js";
import { type BridgeEvent, createBridge } from "./bridge.js";
import { showEmpty, showError, showLoading, translator, workerReason } from "./frame.js";
import { applyTheme, THEME } from "./theme.js";
import type { PreviewFile, RenderContext, Renderer, RunInWorker } from "./types.js";
import { createWorkerHost, WorkerTimeoutError } from "./worker-host.js";

/** The whole-file budget (parse + paint) before the shell gives up. */
export const RENDER_BUDGET_MS = 20_000;

export interface AppDeps {
  win?: Window;
  loadRenderer?: (id: PreviewerId) => Promise<Renderer>;
  runInWorker?: RunInWorker;
  /** Loads a worker module (`assets/<id>.worker.js`); tests pass a fake. */
  importModule?: (url: string) => Promise<{ default?: unknown }>;
  budgetMs?: number;
  /** Tests substitute the bridge to deliver more than one file; the page's bridge delivers one. */
  createBridge?: typeof createBridge;
}

const importModule = (url: string): Promise<{ default?: unknown }> => import(url);

const BASE_CSS = `
/* color-scheme follows the host theme (applyTheme); scrollbars are a thumb on a clear track, inherited */
:root { color-scheme: light dark; scrollbar-color: ${THEME.scrollThumb} transparent; }
html, body { height: 100%; margin: 0; }
body { font: 14px/1.5 ${THEME.font}; color: ${THEME.foreground}; background: ${THEME.background}; }
/* before applyTheme (the host's init) no ground: it would be Canvas, light on a light system whatever
   the host's theme; transparent, the host's pane shows through */
:root:not([data-theme]) body, :root:not([data-theme]) .cap-status { background: transparent; }
#root { position: relative; height: 100%; overflow: auto; }
/* Each scroll region fills its parent. Paint above sticky controls (z-index up to 3) on that
   stationary parent, keeping the region's own inset outline as a fallback without :has(). */
.cap-scroll-region:focus-visible { outline: 2px solid ${THEME.accent}; outline-offset: -2px; }
:has(> .cap-scroll-region:focus-visible) { position: relative; }
:has(> .cap-scroll-region:focus-visible)::after {
  content: ""; position: absolute; inset: 0; z-index: 4; pointer-events: none;
  outline: 2px solid ${THEME.accent}; outline-offset: -2px;
}
@media (forced-colors: active) {
  .cap-scroll-region:focus-visible { outline-color: Highlight; }
  :has(> .cap-scroll-region:focus-visible)::after { outline-color: Highlight; }
}
.cap-content { height: 100%; }
/* Embedded renderers also appear inside an archive, where the pane can be much
   narrower than the viewport. Keep actions usable without widening the pane. */
.cap-content .cap-code-bar button { min-height: 24px; }
.cap-content .cap-pdf-bar { flex-wrap: wrap; }
@media (pointer: coarse), (any-pointer: coarse) and (not (any-pointer: fine)) {
  /* The tab strip scrolls. A fixed minimum must not let long sheet names shrink. */
  .cap-content .cap-sheet-tab { flex: none; }
  .cap-content .cap-pdf-bar button, .cap-content .cap-code-bar button,
  .cap-content .cap-sheet-tab, .cap-content .cap-zip-row {
    min-width: 44px;
    min-height: 44px;
  }
}
.cap-status { position: absolute; inset: 0; background: ${THEME.background}; }
.cap-state { padding: 24px; text-align: center; color: ${THEME.mutedForeground}; }
.cap-error-title { font-weight: 600; color: ${THEME.foreground}; }
.cap-error-reason { margin: 8px 0; overflow-wrap: anywhere; }
`;

function message(e: unknown): string {
  return e instanceof Error && e.message !== "" ? e.message : String(e);
}

interface AppState {
  doc: Document;
  status: HTMLDivElement;
  content: HTMLDivElement;
  loadRenderer: (id: PreviewerId) => Promise<Renderer>;
  runInWorker: RunInWorker;
  budgetMs: number;
  controller: AbortController;
  locale: "zh" | "en";
  t: ReturnType<typeof translator>;
  lifetimeOf: AbortController | undefined;
  failed: boolean;
  rendered: boolean;
  initialized: boolean;
  fail: (reason: string) => void;
}

async function renderPreviewFile(state: AppState, file: PreviewFile): Promise<void> {
  state.lifetimeOf?.abort();
  if (file.size === 0) {
    showEmpty(state.status, state.t);
    return;
  }
  showLoading(state.status, state.t);
  const previewer =
    state.doc.querySelector('meta[name="previewer"]')?.getAttribute("content") ?? "";
  const lifetime = new AbortController();
  state.lifetimeOf = lifetime;
  const onTeardown = () => lifetime.abort();
  state.controller.signal.addEventListener("abort", onTeardown);
  const fileController = new AbortController();
  const onAbort = () => fileController.abort();
  state.controller.signal.addEventListener("abort", onAbort);
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ctx: RenderContext = {
    root: state.content,
    locale: state.locale,
    signal: fileController.signal,
    lifetime: lifetime.signal,
    t: state.t,
    runInWorker: state.runInWorker,
    showError: (reason) => {
      if (!settled) state.fail(reason);
    },
  };
  const timeout = new Promise<never>((_, reject) => {
    // shown as the shell's timeout message (workerReason)
    timer = setTimeout(
      () => reject(new WorkerTimeoutError("preview", state.budgetMs)),
      state.budgetMs,
    );
  });
  try {
    const renderer = await Promise.race([state.loadRenderer(previewer as PreviewerId), timeout]);
    await Promise.race([renderer(file, ctx), timeout]);
    if (!state.failed) {
      state.rendered = true;
      // loading / empty / error are set on the status layer by frame.ts; success too
      state.status.dataset.state = "ready";
      state.status.replaceChildren();
      state.status.style.display = "none";
      state.content.style.visibility = "";
    }
  } catch (e) {
    if (!state.failed) state.fail(workerReason(e, state.locale));
  } finally {
    settled = true;
    clearTimeout(timer);
    fileController.abort();
    state.controller.signal.removeEventListener("abort", onAbort);
    // `onTeardown` stays: the lifetime ends with the embed or the next file, not with the render
  }
}

function handleBridgeEvent(state: AppState, e: BridgeEvent): void {
  switch (e.type) {
    case "init":
      state.locale = e.locale;
      state.t = translator(state.locale);
      state.doc.documentElement.lang = state.locale;
      applyTheme(state.doc, e.theme, e.tokens);
      // a later init (the page re-sent it) only re-themes: never loading over a painted preview
      if (!state.initialized) showLoading(state.status, state.t);
      state.initialized = true;
      break;
    case "theme":
      applyTheme(state.doc, e.theme, e.tokens);
      break;
    case "file":
      void renderPreviewFile(state, e.file);
      break;
  }
}

/** Starts the app in `win`; returns the function that tears it down. */
export function startApp(deps: AppDeps = {}): () => void {
  const win = deps.win ?? window;
  const doc = win.document;
  // The worker scripts sit beside app.js: the shell is `…/ui/<id>`, the assets `…/ui/assets/`.
  // Creating the host touches neither `Worker` nor the modules; the first run does.
  const g = win as Window & typeof globalThis;
  const host = createWorkerHost({
    importModule: deps.importModule ?? importModule,
    Worker: g.Worker,
    createObjectURL: (b) => g.URL.createObjectURL(b),
    revokeObjectURL: (u) => g.URL.revokeObjectURL(u),
    assetBase: new URL("assets/", doc.baseURI).href,
  });

  const root = doc.getElementById("root");
  if (!root) throw new Error("file-preview: #root is missing");
  const style = doc.createElement("style");
  style.textContent = BASE_CSS;
  doc.head.append(style);

  // The renderer paints into `content`; loading / empty / error live in `status`, which overlays it
  // until the render succeeds. `content` is hidden with `visibility`, not `display:none`, so it is
  // laid out while the renderer runs and renderers that measure layout read real sizes.
  // `content` fills the viewport (a definite height): a renderer's own scroller (the sheet's
  // virtual table, the zip tree, pdf pages, docx) does the scrolling, not `#root`; a renderer
  // whose content overflows without a scroller of its own still scrolls through `#root`.
  const status = doc.createElement("div");
  status.className = "cap-status";
  const content = doc.createElement("div");
  content.className = "cap-content";
  content.style.visibility = "hidden";
  root.replaceChildren(status, content);

  const controller = new AbortController();
  const state: AppState = {
    doc,
    status,
    content,
    loadRenderer: deps.loadRenderer ?? defaultLoadRenderer,
    runInWorker: deps.runInWorker ?? host.run,
    budgetMs: deps.budgetMs ?? RENDER_BUDGET_MS,
    controller,
    locale: "en",
    t: translator("en"),
    lifetimeOf: undefined,
    failed: false,
    rendered: false,
    initialized: false,
    fail: (reason: string) => {
      // after teardown nothing is painted: the app is gone, its renderer's late errors with it
      if (controller.signal.aborted) return;
      state.failed = true;
      // the file is given up: no worker keeps parsing it
      host.dispose();
      content.style.visibility = "hidden";
      status.style.display = "";
      showError(status, state.t, reason);
    },
  };

  const stopBridge = (deps.createBridge ?? createBridge)(win, (e) => handleBridgeEvent(state, e));
  // once the preview is painted, a stray error must not replace it
  const onError = (e: ErrorEvent) => {
    if (!state.rendered) state.fail(e.message || message(e.error));
  };
  const onRejection = (e: PromiseRejectionEvent) => {
    if (!state.rendered) state.fail(message(e.reason));
  };
  win.addEventListener("error", onError);
  win.addEventListener("unhandledrejection", onRejection);

  return () => {
    stopBridge();
    win.removeEventListener("error", onError);
    win.removeEventListener("unhandledrejection", onRejection);
    controller.abort();
    // the running worker is terminated and its late result never reaches a renderer
    host.dispose();
  };
}

if (typeof document !== "undefined" && document.querySelector('meta[name="previewer"]')) {
  startApp();
}
