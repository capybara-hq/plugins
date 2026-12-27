// Workspace file I/O: downloads (size-capped), PDF export and uploads from workspace.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsc,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, extname, join, sep } from "node:path";
import type { Download, Page } from "playwright-core";
import { printPdf } from "../devtools-pdf.js";
import type { ToolOp } from "../protocol.js";
import type { SessionCore } from "./core.js";
import { ActionError, type Collector, clip, firstLine } from "./types.js";

const DOWNLOAD_POLL_MS = 250;
const MAX_NAME_BYTES = 200;

/** The largest file an upload reads (Playwright takes uploads from memory). */
export const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

/** Upload types by extension (the page may check it); anything else is octet-stream. */
// capybara:allow-module-state read-only constant (device service process, not the kernel)
const UPLOAD_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".zip": "application/zip",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** The longest prefix of `s` (whole code points) of at most `max` UTF-8 bytes. */
function utf8Prefix(s: string, max: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * A file name safe to create in the downloads directory: no path, control or reserved
 * characters, no leading dots, at most 200 UTF-8 bytes with the extension kept.
 */
export function safeFileName(raw: string): string {
  const visible = [...raw]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f ? "_" : ch;
    })
    .join("");
  const name = basename(visible.replace(/\\/g, "/"))
    .replace(/[/:*?"<>|]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (name === "") return "download";
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;
  let ext = extname(name);
  if (Buffer.byteLength(ext) > 32) ext = "";
  return (
    utf8Prefix(name.slice(0, name.length - ext.length), MAX_NAME_BYTES - Buffer.byteLength(ext)) +
    ext
  );
}

/** Copies the file at `source` into the open descriptor `out`. */
function copyInto(source: string, out: number): void {
  const src = openSync(source, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(src, buf, 0, buf.length, null);
      if (n === 0) break;
      let w = 0;
      while (w < n) w += writeSync(out, buf, w, n - w);
    }
  } finally {
    closeSync(src);
  }
}

/** Whether `real` is `root` or lies beneath it. */
function within(real: string, root: string): boolean {
  return real === root || real.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Whether two stats are the same file. */
const sameFile = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) =>
  a.dev === b.dev && a.ino === b.ino;

interface DownloadEntry {
  name: string;
  done: Promise<void>;
  finished: boolean;
}

/** Manages browser downloads, PDF exports and workspace file uploads. */
export class FilesController {
  /** Downloads in progress, cancelled together when their bytes pass the cap. */
  private readonly activeDownloads = new Set<Download>();
  private downloadPoll: unknown;
  /**
   * Files of downloads cancelled at the cap: Playwright removes them later, and until then they
   * do not count toward the cap of the downloads that follow.
   */
  private readonly cancelledTmp = new Set<string>();
  private readonly reservedDownloads = new Set<string>();
  /** Short download waits: resolved with the saved path when a download of `conv` is saved. */
  private readonly downloadWaiters = new Set<{
    conv: string;
    resolve: (path: string | undefined) => void;
  }>();

  constructor(private readonly core: SessionCore) {}

  dispose(): void {
    if (this.downloadPoll !== undefined) this.core.clock.cancel(this.downloadPoll);
  }

  /**
   * Saves a download into `<workspace>/downloads` under its suggested name (sanitized, numbered
   * when taken). A request in flight waits for it at most `downloadWaitMs`, then says it is still
   * in progress; the result note then comes with a later reply. Downloads in progress are
   * cancelled when together they pass `downloadMaxBytes`, so a page cannot fill the disk.
   * Without a workspace the download is cancelled.
   */
  onDownload(page: Page, d: Download): void {
    const shown = JSON.stringify(clip(d.suggestedFilename(), 300));
    const workspace = this.core.workspace;
    // read now: the page may move to another conversation later, its download's notes stay
    const owner = this.core.ownerOfPage(page)?.owner;
    if (workspace === undefined) {
      d.cancel().catch(() => undefined);
      this.core.noteTo(
        owner,
        `The page started a download (${shown}), which was cancelled: the device has no workspace.`,
      );
      return;
    }
    this.activeDownloads.add(d);
    this.pollDownloads();
    const entry: DownloadEntry = { name: shown, done: Promise.resolve(), finished: false };
    entry.done = this.finishDownload(d, owner, workspace, shown, entry);
    for (const c of this.core.collectors) if (c.conv === owner) c.downloads.push(entry);
  }

  private async finishDownload(
    d: Download,
    owner: string | undefined,
    workspace: string,
    shown: string,
    entry: DownloadEntry,
  ): Promise<void> {
    const note = (text: string) => this.core.noteTo(owner, text);
    let target: string | undefined;
    try {
      const failure = await d.failure();
      if (failure !== null) {
        if (failure !== "canceled") note(`The download of ${shown} failed: ${failure}.`);
        return;
      }
      const tmp = await d.path();
      if (statSync(tmp).size > this.core.downloadMaxBytes) {
        note(
          `The download of ${shown} was not saved: it is larger than ${this.core.downloadMaxBytes} bytes.`,
        );
        return;
      }
      target = this.saveDownload(workspace, safeFileName(d.suggestedFilename()), tmp);
      note(`Downloaded ${shown} to ${target}.`);
      // a download wait of the owner (short or a long wait's watch) is met
      this.notifyDownloadSaved(owner, target);
    } catch (e) {
      note(
        `The download of ${shown} was not saved: ${e instanceof ActionError ? e.message : firstLine(e)}`,
      );
    } finally {
      if (target !== undefined) this.reservedDownloads.delete(target);
      // Playwright keeps the artifact in downloadsPath until deleted: saved, too large, failed
      // or cancelled, it goes now (else saved downloads double disk use and count to the cap)
      await d.delete().catch(() => undefined);
      this.activeDownloads.delete(d);
      entry.finished = true;
    }
  }

  private notifyDownloadSaved(owner: string | undefined, target: string): void {
    if (owner === undefined) return;
    this.core.watches.downloadSaved(owner, target);
    for (const w of [...this.downloadWaiters]) if (w.conv === owner) w.resolve(target);
  }

  async savePdf(page: Page, req: Extract<ToolOp, { op: "pdf" }>): Promise<string> {
    const workspace = this.core.workspace;
    const staging = this.core.downloadsTmp;
    if (workspace === undefined || staging === undefined)
      throw new ActionError(
        "failed",
        "This browser has no workspace downloads directory; ask the user to check the device.",
      );
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    const source = join(staging, `pdf-${randomBytes(16).toString("hex")}`);
    const title =
      typeof req.name === "string" ? req.name : await this.core.bounded(page.title(), "Page");
    const name = `${safeFileName(title.replace(/\.pdf$/i, ""))}.pdf`;
    const cdp = await this.core.ctx.newCDPSession(page);
    try {
      const bytes = await printPdf(cdp, req, source, this.core.downloadMaxBytes).catch(
        (error: unknown) => {
          const message = firstLine(error);
          if (
            this.core.singleProcess &&
            /not supported|method not found|wasn't found/i.test(message)
          )
            throw new ActionError(
              "failed",
              "Saving as PDF needs the full browser; ask the user to update capybara-device on that machine.",
            );
          throw new ActionError(
            "failed",
            `${message} Check the page range or retry with fewer pages.`,
          );
        },
      );
      const target = this.saveDownload(workspace, name, source);
      return `Saved PDF to ${JSON.stringify(target)} (${bytes} bytes).`;
    } finally {
      rmSync(source, { force: true });
      await cdp.detach().catch(() => undefined);
    }
  }

  /**
   * Copies a finished download from Playwright's private file into `<workspace>/downloads` and
   * returns where. The agent owns that directory, so the target is never written through a path
   * it could have swapped: each candidate is created exclusively without following a link
   * (`O_CREAT | O_EXCL | O_NOFOLLOW`), then checked to be the file the resolved path inside the
   * downloads directory names before any byte is written; a mismatch (a directory swapped for a
   * link meanwhile) writes nothing, removes the empty file it made (only while that name still
   * is the file it opened) and fails.
   */
  private saveDownload(workspace: string, name: string, source: string): string {
    const dir = this.downloadsDir(workspace);
    const dirStat = lstatSync(dir);
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let i = 0; i < 1000; i++) {
      const target = join(dir, i === 0 ? name : `${stem} (${i})${ext}`);
      if (this.reservedDownloads.has(target)) continue;
      const out = this.openExclusiveDownload(target);
      if (out === undefined) continue;
      this.reservedDownloads.add(target);
      try {
        this.verifyDownloadTarget(target, dir, dirStat, out);
        copyInto(source, out);
        return target;
      } finally {
        closeSync(out);
        this.reservedDownloads.delete(target);
      }
    }
    throw new ActionError("failed", `No free name for ${name} in ${dir}; remove old downloads.`);
  }

  private openExclusiveDownload(target: string): number | undefined {
    try {
      return openSync(target, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o664);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return undefined;
      throw e;
    }
  }

  private verifyDownloadTarget(
    target: string,
    dir: string,
    dirStat: { dev: number; ino: number },
    out: number,
  ): void {
    let real: string;
    try {
      real = realpathSync(target);
    } catch {
      real = "";
    }
    const opened = fstatSync(out);
    const placed = real !== "" && within(real, dir) && sameFile(opened, statSync(real));
    if (placed && sameFile(dirStat, lstatSync(dir))) return;
    // the file landed where a swapped link pointed: take back exactly that empty file
    try {
      if (real !== "" && sameFile(opened, lstatSync(real)) && opened.size === 0) unlinkSync(real);
    } catch {
      // gone or changed again: never remove anything else
    }
    throw new ActionError(
      "failed",
      `${dir} changed while the download was saved; nothing was written. Retry the download.`,
    );
  }

  /** `<workspace>/downloads` resolved, refusing one that is a link or not a directory. */
  private downloadsDir(workspace: string): string {
    const root = realpathSync(workspace);
    const dir = join(root, "downloads");
    mkdirSync(dir, { recursive: true });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(dir) !== dir) {
      throw new ActionError(
        "failed",
        `${dir} is not a plain directory in the workspace; remove it so downloads can be saved.`,
      );
    }
    return dir;
  }

  /**
   * While downloads run, sums the bytes of Playwright's in-progress files and cancels every
   * running download once the sum passes the cap.
   */
  private pollDownloads(): void {
    if (this.downloadPoll !== undefined || this.activeDownloads.size === 0) return;
    this.downloadPoll = this.core.clock.schedule(() => {
      this.downloadPoll = undefined;
      this.checkDownloadBudget();
    }, DOWNLOAD_POLL_MS);
  }

  private checkDownloadBudget(): void {
    if (this.activeDownloads.size === 0) return;
    const { bytes, names } = this.measureInProgressDownloads();
    if (bytes > this.core.downloadMaxBytes) {
      this.cancelActiveDownloads(names);
      return;
    }
    this.pollDownloads();
  }

  private measureInProgressDownloads(): { bytes: number; names: string[] } {
    const dir = this.core.downloadsTmp;
    if (dir === undefined) return { bytes: 0, names: [] };
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      // not created yet
    }
    for (const f of this.cancelledTmp) if (!names.includes(f)) this.cancelledTmp.delete(f);
    let bytes = 0;
    for (const f of names) {
      if (this.cancelledTmp.has(f)) continue;
      try {
        bytes += statSync(join(dir, f)).size;
      } catch {
        // finished and moved meanwhile
      }
    }
    return { bytes, names };
  }

  private cancelActiveDownloads(names: readonly string[]): void {
    for (const f of names) this.cancelledTmp.add(f);
    for (const d of this.activeDownloads) {
      this.core.noteTo(
        this.core.ownerOfPage(d.page())?.owner,
        `The download of ${JSON.stringify(clip(d.suggestedFilename(), 300))} was cancelled: downloads in progress passed ${this.core.downloadMaxBytes} bytes.`,
      );
      d.cancel().catch(() => undefined);
    }
    this.activeDownloads.clear();
  }

  /**
   * An upload's bytes, read here and handed to Chromium from memory (never a path Chromium would
   * open later, after the agent could have swapped it for a link to the service's own files):
   * opened without following a final link, then accepted only when the resolved path lies in the
   * workspace and names the very file opened (an intermediate link swapped in either way shows as
   * another file), a regular file of at most {@link UPLOAD_MAX_BYTES}.
   */
  readUpload(path: string): { name: string; mimeType: string; buffer: Buffer } {
    const root = this.uploadRoot();
    let fd: number;
    try {
      fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw new ActionError(
        "failed",
        code === "ELOOP"
          ? `${path} is a symbolic link; upload the file it points to by its own path in the workspace.`
          : `No readable file at ${path}; give the absolute path of a file in the workspace (${root}).`,
      );
    }
    try {
      const opened = fstatSync(fd);
      let real = "";
      try {
        real = realpathSync(path);
      } catch {
        real = "";
      }
      if (!within(real, root) || !sameFile(opened, statSync(real)))
        throw new ActionError(
          "failed",
          `Upload paths must be inside the workspace (${root}); copy the file there first.`,
        );
      if (!opened.isFile())
        throw new ActionError("failed", `${path} is not a regular file; upload a file.`);
      if (opened.size > UPLOAD_MAX_BYTES)
        throw new ActionError(
          "failed",
          `${path} is larger than ${UPLOAD_MAX_BYTES} bytes, the most an upload takes.`,
        );
      const buffer = Buffer.alloc(opened.size);
      let off = 0;
      while (off < buffer.length) {
        const n = readSync(fd, buffer, off, buffer.length - off, off);
        if (n === 0) break;
        off += n;
      }
      const name = basename(real);
      return {
        name,
        mimeType: UPLOAD_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream",
        buffer: buffer.subarray(0, off),
      };
    } finally {
      closeSync(fd);
    }
  }

  /** The resolved workspace uploads come from. */
  private uploadRoot(): string {
    const workspace = this.core.workspace;
    if (workspace === undefined) {
      throw new ActionError("failed", "Uploads are unavailable: the device has no workspace.");
    }
    return realpathSync(workspace);
  }

  /**
   * Waits for the request's downloads at most `downloadWaitMs`; those still running are noted as
   * in progress (their result note comes later).
   */
  async settleDownloads(c: Collector): Promise<void> {
    if (c.downloads.length === 0) return;
    let timer: unknown;
    await Promise.race([
      Promise.allSettled(c.downloads.map((x) => x.done)),
      new Promise<void>((r) => {
        timer = this.core.clock.schedule(r, this.core.downloadWaitMs);
      }),
    ]);
    this.core.clock.cancel(timer);
    for (const x of c.downloads) {
      if (!x.finished)
        c.notes.push(
          `Download still in progress: ${x.name}; a later reply says where it was saved.`,
        );
    }
  }

  /** The saved path of the conversation's next download within `ms`, else undefined. */
  nextDownload(conv: string, ms: number): Promise<string | undefined> {
    return new Promise((resolve) => {
      let timer: unknown;
      const w = {
        conv,
        resolve: (path: string | undefined) => {
          this.downloadWaiters.delete(w);
          this.core.clock.cancel(timer);
          resolve(path);
        },
      };
      this.downloadWaiters.add(w);
      timer = this.core.clock.schedule(() => w.resolve(undefined), ms);
    });
  }
}
