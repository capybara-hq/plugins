/**
 * Archive previewer: the directory tree on the left and the selected entry on the right.
 *
 * The archive is read in the `zip` worker under strict limits (see `workers/zip.logic.ts`). A
 * worker lives for one request, so this side keeps the archive bytes and the one running total of
 * inflated bytes (100 MiB for an archive and everything opened from it): an extraction reserves
 * the entry's declared size before it starts (the worker enforces actual == declared), and the
 * reservation stays when the selection moves on; a late result is cached, not dropped. A failed
 * extraction gives its reservation back and keeps its error: a retry shows it without a worker.
 * An entry is previewed by the renderer its extension picks; bitmaps become `<img src="blob:…">`.
 * A zip inside the archive opens one level deep; a zip inside that is listed but not opened.
 */
import type { PreviewerId } from "../../src/previewers.js";
import { formatCount, mib, showEmpty, workerReason } from "../app/frame.js";
import { THEME } from "../app/theme.js";
import type { PreviewFile, RenderContext, Renderer } from "../app/types.js";
import {
  ARCHIVE_LIMIT,
  ENTRY_LIMIT,
  MAX_ENTRIES,
  type ZipEntry,
  type ZipErrorCode,
  type ZipExtractInput,
  type ZipExtractOutput,
  type ZipListInput,
  type ZipListOutput,
} from "../shared/zip.js";

/** Above this many entries only the first level of folders starts open. */
const OPEN_ALL_UP_TO = 500;
const MAX_NESTING = 1;

const STRINGS = {
  zh: {
    invalid: "这不是有效的压缩包（文件已损坏，或扩展名与内容不符）",
    truncated: `压缩包内条目过多，仅列出前 ${formatCount(MAX_ENTRIES, "zh")} 项`,
    locked: "已加密",
    encrypted: "此条目已加密，无法预览",
    tooLarge: `此条目超过 ${mib(ENTRY_LIMIT)} MiB，无法预览`,
    limit: `已达到此压缩包的解压上限（${mib(ARCHIVE_LIMIT)} MiB）`,
    nested: "不再展开压缩包中的压缩包",
    noPreview: "此类型的文件无法预览",
    loading: "正在读取…",
    pick: "选择文件进行预览",
    folder: "文件夹",
    corrupt: "此条目已损坏，无法读取",
    unsupported: "不支持此条目的压缩方式",
    notFound: "在压缩包中找不到此条目",
  },
  en: {
    invalid: "This is not a valid zip archive (the file is corrupt or not what its name says)",
    truncated: `The archive has too many entries: showing the first ${formatCount(MAX_ENTRIES, "en")}`,
    locked: "Encrypted",
    encrypted: "This entry is encrypted and cannot be previewed",
    tooLarge: `This entry is larger than ${mib(ENTRY_LIMIT)} MiB and cannot be previewed`,
    limit: `This archive reached its decompression limit (${mib(ARCHIVE_LIMIT)} MiB)`,
    nested: "An archive inside an archive is not opened",
    noPreview: "This file type cannot be previewed",
    loading: "Reading…",
    pick: "Select a file to preview it",
    folder: "Folder",
    corrupt: "This entry is corrupt and cannot be read",
    unsupported: "This entry's compression method is not supported",
    notFound: "This entry was not found in the archive",
  },
} as const;

const STYLE = `
.cap-content:has(> .cap-zip),.cap-zip-pane:has(> .cap-zip){container-type:inline-size}
.cap-zip{display:flex;height:100%;min-height:0;font-family:${THEME.font};font-size:13px}
.cap-zip-side{flex:0 0 clamp(280px,32%,380px);max-width:45%;display:flex;flex-direction:column;min-height:0;border-right:1px solid ${THEME.border}}
.cap-zip-note{padding:6px 12px;font-size:12px;color:${THEME.mutedForeground}}
.cap-zip-tree{margin:0;padding:0;list-style:none;overflow:auto;flex:1;min-height:0}
.cap-zip-tree ul{margin:0;padding:0 0 0 14px;list-style:none}
.cap-zip-tree ul[hidden]{display:none}
.cap-zip-row{display:flex;gap:8px;align-items:baseline;width:100%;text-align:left;font:inherit;color:inherit;background:none;border:0;padding:5px 10px;min-height:30px;line-height:18px;cursor:pointer}
.cap-zip-row:focus-visible{outline:2px solid currentColor;outline-offset:-2px}
.cap-zip-row:hover{background:${THEME.hover}}
.cap-zip-row[aria-current="true"]{background:${THEME.hover};color:${THEME.accent}}
.cap-zip-name{flex:1;min-width:0;white-space:normal;overflow-wrap:anywhere}
.cap-zip-folder>.cap-zip-name{font-weight:600}
.cap-zip-meta{flex:none;font-size:11px;color:${THEME.mutedForeground};font-family:${THEME.fontMono}}
.cap-zip-lock{flex:none;font-size:11px;color:${THEME.danger}}
.cap-zip-detail{flex:1;min-width:0;min-height:0;overflow:auto;display:flex;flex-direction:column}
.cap-zip-pane{flex:1;min-height:0;display:flex;flex-direction:column;overflow:auto}
.cap-zip-error{padding:16px;color:${THEME.danger}}
.cap-zip-image{max-width:100%;max-height:100%;object-fit:contain;margin:auto;padding:12px;box-sizing:border-box}
@container (width < 600px){
  .cap-zip{flex-direction:column}
  .cap-zip-side{flex:0 1 auto;max-height:46%;max-width:none;border-right:none;border-bottom:1px solid ${THEME.border};box-sizing:border-box}
  .cap-zip-tree{flex:auto;padding-block:4px}
  .cap-zip-tree ul{padding-left:12px}
  .cap-zip-row{min-height:36px;padding:5px 12px}
}
`;

/**
 * The extensions each previewer accepts, mirroring `PREVIEWERS` in `src/previewers.ts` (a test
 * keeps them equal). `src/previewers.ts` imports the SDK, which the browser bundle must not pull
 * in, so the embed carries its own copy of the extension rules.
 */
export const EXTENSIONS: Record<PreviewerId, readonly string[]> = {
  code: [
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "go",
    "rs",
    "java",
    "kt",
    "swift",
    "c",
    "h",
    "cpp",
    "hpp",
    "cs",
    "rb",
    "php",
    "sh",
    "bash",
    "zsh",
    "ps1",
    "sql",
    "json",
    "jsonc",
    "yaml",
    "yml",
    "toml",
    "ini",
    "xml",
    "css",
    "scss",
    "vue",
    "svelte",
    "dockerfile",
    "makefile",
    "gradle",
    "proto",
    "graphql",
    "lua",
    "r",
    "dart",
    "scala",
    "txt",
    "log",
    "env",
  ],
  zip: ["zip", "jar"],
  sheet: ["xlsx", "xlsm"],
  docx: ["docx"],
  pdf: ["pdf"],
  svg: ["svg"],
};
const MIME: Record<PreviewerId, string> = {
  code: "text/plain",
  zip: "application/zip",
  sheet: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  svg: "image/svg+xml",
};

const BITMAPS: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
/**
 * Text the code previewer shows for entries no other previewer claims (HTML is shown as source:
 * only the kernel renders it).
 */
const AS_CODE = new Set(["md", "markdown", "csv", "tsv", "html", "htm"]);

function extOf(name: string): string {
  const base = (name.split("/").pop() ?? name).toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot < 0 ? base : base.slice(dot + 1);
}

/** The previewer an entry name selects, by the same extension rules the host uses. */
function previewerFor(name: string): { id: PreviewerId; mime: string } | undefined {
  const ext = extOf(name);
  if (AS_CODE.has(ext)) return { id: "code", mime: "text/plain" };
  const id = (Object.keys(EXTENSIONS) as PreviewerId[]).find((k) => EXTENSIONS[k].includes(ext));
  return id === undefined ? undefined : { id, mime: MIME[id] };
}

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

interface Node {
  name: string;
  entry?: ZipEntry;
  children: Map<string, Node>;
}

function buildTree(entries: ZipEntry[]): Node {
  const root: Node = { name: "", children: new Map() };
  for (const e of entries) {
    const parts = e.path.split("/").filter((p) => p !== "");
    let at = root;
    parts.forEach((part, i) => {
      const last = i === parts.length - 1;
      let key = part;
      let next = at.children.get(key);
      // a repeated path keeps its own node: the records are distinct (extracted by index)
      if (last && next?.entry !== undefined) {
        for (let n = 2; at.children.has(key); n++) key = `${part} (${n})`;
        next = undefined;
      }
      if (next === undefined) {
        next = { name: key, children: new Map() };
        at.children.set(key, next);
      }
      if (last) next.entry = e;
      at = next;
    });
  }
  return root;
}

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (className !== undefined) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function ensureStyle(doc: Document): void {
  if (doc.getElementById("cap-zip-style")) return;
  const style = el(doc, "style", undefined, STYLE);
  style.id = "cap-zip-style";
  doc.head.append(style);
}

/**
 * The renderer of an entry. It does not use `loadRenderer` from `./index.js`: importing the index
 * from a renderer folds the index into a shared chunk and the app's per-renderer lazy imports
 * move out of `app.js` (the zip previewer itself is handled in place, one level deep).
 */
async function entryRenderer(id: PreviewerId): Promise<Renderer> {
  switch (id) {
    case "code":
      return (await import("./code.js")).render;
    case "sheet":
      return (await import("./sheet.js")).render;
    case "docx":
      return (await import("./docx.js")).render;
    case "pdf":
      return (await import("./pdf.js")).render;
    case "svg":
      return (await import("./svg.js")).render;
    case "zip":
      return render;
  }
}

/** What one top-level archive and every archive opened from it share. */
interface Budget {
  limit: number;
  /** Declared bytes of every extraction started (finished or in flight). */
  reserved: number;
  /** Extracted entries by `<archive path>#<index>`: a reopened archive finds them again. */
  cache: Map<string, ArrayBuffer>;
  pending: Map<string, Promise<ArrayBuffer>>;
  /** Extractions that failed, by the same key: the error, shown again on a retry. */
  failed: Map<string, unknown>;
}

type ZipStrings = (typeof STRINGS)["en"] | (typeof STRINGS)["zh"];
type ZipSender = <O>(
  input: Omit<ZipListInput, "data"> | Omit<ZipExtractInput, "data">,
) => Promise<O>;

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareTreeNodes(a: Node, b: Node): number {
  const fa = a.children.size > 0 || a.entry?.dir === true;
  const fb = b.children.size > 0 || b.entry?.dir === true;
  if (fa !== fb) return fa ? -1 : 1;
  return compareStrings(a.name, b.name);
}

function zipErrorText(e: unknown, s: ZipStrings, locale: RenderContext["locale"]): string {
  const m = e instanceof Error ? e.message : String(e);
  const codes: Record<ZipErrorCode, string> = {
    invalid: s.invalid,
    "entry-too-large": s.tooLarge,
    limit: s.limit,
    corrupt: s.corrupt,
    "unsupported-method": s.unsupported,
    encrypted: s.encrypted,
    "not-found": s.notFound,
  };
  return Object.hasOwn(codes, m) ? codes[m as ZipErrorCode] : workerReason(e, locale);
}

async function extractMissingEntryBytes(
  entry: ZipEntry,
  key: string,
  budget: Budget,
  send: ZipSender,
  doc: Document,
  pane: HTMLElement,
  sel: AbortController,
  fail: (text: string) => void,
  s: ZipStrings,
  locale: RenderContext["locale"],
): Promise<ArrayBuffer | undefined> {
  pane.replaceChildren(el(doc, "div", "cap-zip-note", s.loading));
  let job = budget.pending.get(key);
  if (job === undefined) {
    // reserve the declared size first: concurrent and abandoned extractions all count
    if (entry.size <= ENTRY_LIMIT && budget.reserved + entry.size > budget.limit) {
      fail(s.limit);
      return undefined;
    }
    const size = entry.size;
    if (size <= ENTRY_LIMIT) budget.reserved += size;
    const started = send<ZipExtractOutput>({
      op: "extract",
      index: entry.index,
      budget: size,
    }).then(
      (out) => {
        budget.cache.set(key, out.data);
        budget.pending.delete(key);
        return out.data;
      },
      (e: unknown) => {
        // nothing was kept: the reservation goes back
        if (size <= ENTRY_LIMIT) budget.reserved -= size;
        budget.pending.delete(key);
        budget.failed.set(key, e);
        throw e;
      },
    );
    budget.pending.set(key, started);
    job = started;
  }
  try {
    const bytes = await job;
    return sel.signal.aborted ? undefined : bytes;
  } catch (e) {
    if (!sel.signal.aborted) fail(zipErrorText(e, s, locale));
    return undefined;
  }
}

interface ArchiveViewState {
  doc: Document;
  ctx: RenderContext;
  s: ZipStrings;
  depth: number;
  budget: Budget;
  prefix: string;
  detail: HTMLElement;
  send: ZipSender;
  selection: AbortController | undefined;
  imageUrl: string | undefined;
  current: HTMLElement | undefined;
  stop: () => void;
}

function mountBitmapEntry(
  view: ArchiveViewState,
  pane: HTMLElement,
  bitmap: string,
  name: string,
  bytes: ArrayBuffer,
): void {
  view.imageUrl = URL.createObjectURL(new Blob([bytes.slice(0)], { type: bitmap }));
  const img = el(view.doc, "img", "cap-zip-image");
  img.src = view.imageUrl;
  img.alt = name;
  pane.replaceChildren(img);
}

async function selectArchiveEntry(
  view: ArchiveViewState,
  entry: ZipEntry,
  rowEl: HTMLElement,
): Promise<void> {
  const { doc, ctx, s, depth, budget, prefix, detail, send } = view;
  view.stop();
  view.current?.removeAttribute("aria-current");
  view.current = rowEl;
  rowEl.setAttribute("aria-current", "true");
  const sel = new AbortController();
  view.selection = sel;
  const pane = el(doc, "div", "cap-zip-pane");
  detail.replaceChildren(pane);
  const fail = (text: string) => {
    pane.replaceChildren(el(doc, "div", "cap-zip-error", text));
  };
  if (entry.encrypted) {
    fail(s.encrypted);
    return;
  }
  const ext = extOf(entry.path);
  const name = entry.path.split("/").pop() ?? entry.path;
  const isZip = EXTENSIONS.zip.includes(ext);
  if (isZip && depth >= MAX_NESTING) {
    pane.replaceChildren(el(doc, "div", "cap-zip-note", s.nested));
    return;
  }
  const bitmap = BITMAPS[ext];
  const target = bitmap === undefined ? previewerFor(name) : undefined;
  if (bitmap === undefined && target === undefined) {
    pane.replaceChildren(el(doc, "div", "cap-zip-note", s.noPreview));
    return;
  }

  const key = `${prefix}${entry.index}`;
  if (budget.failed.has(key)) {
    fail(zipErrorText(budget.failed.get(key), s, ctx.locale));
    return;
  }
  let bytes = budget.cache.get(key);
  if (bytes === undefined) {
    bytes = await extractMissingEntryBytes(
      entry,
      key,
      budget,
      send,
      doc,
      pane,
      sel,
      fail,
      s,
      ctx.locale,
    );
    if (bytes === undefined || sel.signal.aborted) return;
  }

  if (bitmap !== undefined) {
    mountBitmapEntry(view, pane, bitmap, name, bytes);
    return;
  }
  const inner: PreviewFile = {
    name,
    contentType: target?.mime ?? "",
    size: bytes.byteLength,
    data: bytes.slice(0),
  };
  const subCtx: RenderContext = {
    ...ctx,
    root: pane,
    signal: sel.signal,
    lifetime: sel.signal,
    showError: (reason) => {
      if (!sel.signal.aborted) fail(reason);
    },
  };
  try {
    if (isZip) await renderArchive(inner, subCtx, depth + 1, budget, `${key}/`);
    else await (await entryRenderer((target as { id: PreviewerId }).id))(inner, subCtx);
  } catch (e) {
    if (!sel.signal.aborted) fail(zipErrorText(e, s, ctx.locale));
  }
}

function buildFileTreeItem(
  doc: Document,
  child: Node,
  entry: ZipEntry,
  s: ZipStrings,
  onSelect: (entry: ZipEntry, btn: HTMLButtonElement) => void,
): HTMLLIElement {
  const li = el(doc, "li");
  const btn = el(doc, "button", "cap-zip-row");
  btn.type = "button";
  btn.append(el(doc, "span", "cap-zip-name", child.name));
  btn.dataset.encrypted = String(entry.encrypted);
  if (entry.encrypted) btn.append(el(doc, "span", "cap-zip-lock", s.locked));
  btn.append(el(doc, "span", "cap-zip-meta", formatSize(entry.size)));
  if (entry.modified !== "") btn.title = entry.modified;
  btn.addEventListener("click", () => onSelect(entry, btn));
  li.append(btn);
  return li;
}

function mountArchiveTree(
  doc: Document,
  node: Node,
  into: HTMLElement,
  level: number,
  openAll: boolean,
  s: ZipStrings,
  onSelect: (entry: ZipEntry, btn: HTMLButtonElement) => void,
): void {
  const sorted = [...node.children.values()].sort(compareTreeNodes);
  for (const child of sorted) {
    const isFolder = child.children.size > 0 || child.entry?.dir === true;
    if (isFolder) {
      const li = el(doc, "li");
      const btn = el(doc, "button", "cap-zip-row cap-zip-folder");
      btn.type = "button";
      btn.title = s.folder;
      btn.append(el(doc, "span", "cap-zip-name", child.name));
      const list = el(doc, "ul");
      list.hidden = !(openAll || level === 0);
      btn.setAttribute("aria-expanded", String(!list.hidden));
      btn.addEventListener("click", () => {
        list.hidden = !list.hidden;
        btn.setAttribute("aria-expanded", String(!list.hidden));
      });
      li.append(btn, list);
      mountArchiveTree(doc, child, list, level + 1, openAll, s, onSelect);
      into.append(li);
    } else if (child.entry !== undefined) {
      into.append(buildFileTreeItem(doc, child, child.entry, s, onSelect));
    }
  }
}

async function renderArchive(
  file: PreviewFile,
  ctx: RenderContext,
  depth: number,
  budget: Budget,
  prefix: string,
): Promise<void> {
  const s = STRINGS[ctx.locale];
  const doc = ctx.root.ownerDocument;
  if (file.size === 0 || file.data.byteLength === 0) {
    showEmpty(ctx.root, ctx.t);
    return;
  }
  // a copy goes to each worker: transferring file.data would detach the archive for the next one
  const send: ZipSender = <O>(
    input: Omit<ZipListInput, "data"> | Omit<ZipExtractInput, "data">,
  ): Promise<O> => {
    const data = file.data.slice(0);
    return ctx.runInWorker<ZipListInput | ZipExtractInput, O>(
      "zip",
      { ...input, data } as ZipListInput | ZipExtractInput,
      { transfer: [data] },
    );
  };

  let listing: ZipListOutput;
  try {
    listing = await send<ZipListOutput>({ op: "list" });
  } catch (e) {
    if (ctx.signal.aborted) return;
    ctx.showError(workerReason(e, ctx.locale));
    return;
  }
  if (ctx.signal.aborted) return;
  if (listing.error === "invalid") {
    ctx.showError(s.invalid);
    return;
  }
  if (listing.entries.length === 0) {
    showEmpty(ctx.root, ctx.t);
    return;
  }

  ensureStyle(doc);
  const wrap = el(doc, "div", "cap-zip");
  const side = el(doc, "div", "cap-zip-side");
  if (listing.truncated) side.append(el(doc, "div", "cap-zip-note cap-zip-truncated", s.truncated));
  const treeEl = el(doc, "ul", "cap-zip-tree");
  const detail = el(doc, "div", "cap-zip-detail");
  detail.append(el(doc, "div", "cap-zip-note", s.pick));
  side.append(treeEl);
  wrap.append(side, detail);

  const view: ArchiveViewState = {
    doc,
    ctx,
    s,
    depth,
    budget,
    prefix,
    detail,
    send,
    selection: undefined,
    imageUrl: undefined,
    current: undefined,
    stop: () => {
      view.selection?.abort();
      if (view.imageUrl !== undefined) URL.revokeObjectURL(view.imageUrl);
      view.imageUrl = undefined;
    },
  };
  ctx.lifetime.addEventListener("abort", view.stop, { once: true });

  const openAll = listing.entries.length <= OPEN_ALL_UP_TO;
  mountArchiveTree(doc, buildTree(listing.entries), treeEl, 0, openAll, s, (entry, btn) => {
    void selectArchiveEntry(view, entry, btn);
  });

  ctx.root.replaceChildren(wrap);
}

/** A renderer with its own archive budget (the tests lower it; the shell uses `render`). */
export function createRender(limit: number): Renderer {
  return (file, ctx) =>
    renderArchive(
      file,
      ctx,
      0,
      { limit, reserved: 0, cache: new Map(), pending: new Map(), failed: new Map() },
      "",
    );
}

export const render: Renderer = createRender(ARCHIVE_LIMIT);
