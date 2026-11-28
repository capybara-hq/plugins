import { closeSync, openSync, rmSync, writeSync } from "node:fs";
import type { CDPSession } from "playwright-core";
import type { ToolOp } from "./protocol.js";

type PdfOptions = Extract<ToolOp, { op: "pdf" }>;

/** Prints into a new private staging file and closes the Chromium stream even on failure. */
export async function printPdf(
  cdp: CDPSession,
  req: PdfOptions,
  stage: string,
  maxBytes: number,
): Promise<number> {
  const letter = req.format === "Letter";
  const { stream } = await cdp.send("Page.printToPDF", {
    transferMode: "ReturnAsStream",
    landscape: req.landscape === true,
    printBackground: req.printBackground !== false,
    paperWidth: letter ? 8.5 : 210 / 25.4,
    paperHeight: letter ? 11 : 297 / 25.4,
    ...(typeof req.pageRanges === "string" ? { pageRanges: req.pageRanges } : {}),
  });
  if (stream === undefined) throw new Error("The browser did not return a PDF stream.");
  let out: number | undefined;
  let bytes = 0;
  try {
    out = openSync(stage, "wx", 0o600);
    for (;;) {
      const part = await cdp.send("IO.read", { handle: stream, size: 64 * 1024 });
      const chunk = Buffer.from(part.data, part.base64Encoded ? "base64" : "utf8");
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error(`The PDF exceeds the ${maxBytes}-byte download limit.`);
      for (let offset = 0; offset < chunk.length; ) {
        offset += writeSync(out, chunk, offset, chunk.length - offset);
      }
      if (part.eof) return bytes;
    }
  } catch (error) {
    if (out !== undefined) rmSync(stage, { force: true });
    throw error;
  } finally {
    if (out !== undefined) closeSync(out);
    await cdp.send("IO.close", { handle: stream }).catch(() => undefined);
  }
}
