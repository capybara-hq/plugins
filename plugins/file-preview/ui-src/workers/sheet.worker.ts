/**
 * Worker side of the sheet previewer: exceljs parses the workbook into plain text rows, capped at
 * `MAX_ROWS` x `MAX_COLS` per sheet and `MAX_CELLS` per workbook.
 */
import ExcelJS from "exceljs";
import {
  MAX_CELLS,
  MAX_COLS,
  MAX_ENTRY_BYTES,
  MAX_ROWS,
  MAX_TOTAL_BYTES,
  type SheetData,
  type SheetInput,
  type SheetMerge,
  type SheetOutput,
} from "../shared/sheet.js";
import { MAX_ENTRIES } from "../shared/zip.js";
import { serve } from "./serve.js";
import { verifyArchive } from "./zip.logic.js";

/** Column letters ("AB") to a 0-based index. */
function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** "A1:C3" to a 0-based merge, or undefined for anything else. */
function parseMerge(ref: string): SheetMerge | undefined {
  const m = /^\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/.exec(ref);
  if (m === null) return undefined;
  return {
    r1: Number(m[2]) - 1,
    c1: colIndex(m[1] as string),
    r2: Number(m[4]) - 1,
    c2: colIndex(m[3] as string),
  };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

// Excel prints English names unless the file carries a locale (`[$-804]`), which we do not honor.
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function formatDayToken(t: string, d: Date): string {
  const day = d.getUTCDay();
  if (t.length >= 4) return DAYS[day] as string;
  if (t.length === 3) return (DAYS[day] as string).slice(0, 3);
  return t.length === 1 ? String(d.getUTCDate()) : pad(d.getUTCDate());
}

function formatMonthOrMinuteToken(tokens: string[], i: number, t: string, d: Date): string {
  // minutes right after an hour token or right before a seconds token, else the month
  const prev = tokens
    .slice(0, i)
    .reverse()
    .find((x) => /^[a-z]/i.test(x) && !/^am|^a\//i.test(x));
  const next = tokens.slice(i + 1).find((x) => /^[a-z]/i.test(x));
  const minute = /^h/i.test(prev ?? "") || /^s/i.test(next ?? "");
  if (minute) return t.length === 1 ? String(d.getUTCMinutes()) : pad(d.getUTCMinutes());
  const name = MONTHS[d.getUTCMonth()] as string;
  if (t.length >= 5) return name.slice(0, 1);
  if (t.length === 4) return name;
  if (t.length === 3) return name.slice(0, 3);
  return t.length === 1 ? String(d.getUTCMonth() + 1) : pad(d.getUTCMonth() + 1);
}

function formatAmPmToken(t: string, d: Date): string {
  const pm = d.getUTCHours() >= 12;
  if (t === "a/p") return pm ? "P" : "A";
  return pm ? "PM" : "AM";
}

function formatDateToken(tok: string, i: number, tokens: string[], d: Date, ampm: boolean): string {
  if (tok.startsWith('"')) return tok.slice(1, -1);
  if (tok.startsWith("\\")) return tok.slice(1);
  const t = tok.toLowerCase();
  if (t === "am/pm" || t === "a/p") return formatAmPmToken(t, d);
  const ch = t[0];
  if (ch === "y") return t.length <= 2 ? pad(d.getUTCFullYear() % 100) : pad(d.getUTCFullYear(), 4);
  if (ch === "d") return formatDayToken(t, d);
  if (ch === "h") {
    const h = ampm ? d.getUTCHours() % 12 || 12 : d.getUTCHours();
    return t.length === 1 ? String(h) : pad(h);
  }
  if (ch === "s") return t.length === 1 ? String(d.getUTCSeconds()) : pad(d.getUTCSeconds());
  if (ch === "m") return formatMonthOrMinuteToken(tokens, i, t, d);
  return tok;
}

/** Formats a date with the date/time tokens of an Excel number format (UTC, as exceljs reads it). */
export function formatDate(d: Date, numFmt: string | undefined): string {
  // an out-of-range serial is an Invalid Date: show nothing derived from it
  if (Number.isNaN(d.getTime())) return "";
  const iso = d.toISOString();
  const fmt = (numFmt ?? "").split(";")[0]?.replace(/\[[^\]]*\]/g, "") ?? "";
  if (!/[ymdhs]/i.test(fmt.replace(/"[^"]*"/g, ""))) {
    return iso.endsWith("T00:00:00.000Z")
      ? iso.slice(0, 10)
      : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
  }
  const ampm = /am\/pm|a\/p/i.test(fmt);
  const tokens = fmt.match(/"[^"]*"|am\/pm|a\/p|y+|m+|d+|h+|s+|\\.|./gi) ?? [];
  let out = "";
  tokens.forEach((tok, i) => {
    out += formatDateToken(tok, i, tokens, d, ampm);
  });
  return out;
}

function cellText(cell: ExcelJS.Cell): string {
  const v = cell.value;
  if (v instanceof Date) return formatDate(v, cell.numFmt) || cell.text;
  if (typeof v === "object" && v !== null && "result" in v && v.result instanceof Date) {
    return formatDate(v.result, cell.numFmt) || cell.text;
  }
  return cell.text;
}

function collectSheetMerges(
  ws: ExcelJS.Worksheet,
  nRows: number,
  width: number,
  truncatedCells: boolean,
): SheetMerge[] {
  const refs = (ws.model as { merges?: string[] }).merges ?? [];
  const merges: SheetMerge[] = [];
  // clipped to what was kept: the rows that made it in, and the columns up to the cap (or, when
  // the cell budget ran out, up to the widest kept row)
  const lastCol = truncatedCells ? width - 1 : MAX_COLS - 1;
  for (const ref of refs) {
    const m = parseMerge(ref);
    if (m === undefined || m.r1 >= nRows || m.c1 > lastCol) continue;
    merges.push({ ...m, r2: Math.min(m.r2, nRows - 1), c2: Math.min(m.c2, lastCol) });
  }
  return merges;
}

function hasValuesPastMaxRows(ws: ExcelJS.Worksheet): boolean {
  for (let r = ws.rowCount; r > MAX_ROWS; r--) {
    if (ws.findRow(r)?.hasValues) return true;
  }
  return false;
}

function extractWorksheet(ws: ExcelJS.Worksheet, budget: { remaining: number }): SheetData {
  const rows: string[][] = [];
  let truncatedCols = false;
  let truncatedCells = false;
  let width = 0;
  // rows past MAX_ROWS are never visited; only whether any of them holds a value is asked
  const last = Math.min(ws.rowCount, MAX_ROWS);
  for (let r = 1; r <= last && !truncatedCells; r++) {
    const row = ws.findRow(r);
    if (row === undefined) continue;
    const out: string[] = [];
    row.eachCell({ includeEmpty: false }, (cell, c) => {
      if (c > MAX_COLS) {
        truncatedCols = true;
        return;
      }
      if (budget.remaining <= 0) {
        truncatedCells = true;
        return;
      }
      budget.remaining--;
      while (out.length < c - 1) out.push("");
      out[c - 1] = cellText(cell);
    });
    if (truncatedCells && out.length === 0) continue;
    while (rows.length < r - 1) rows.push([]);
    rows.push(out);
    width = Math.max(width, out.length);
  }
  const truncatedRows = hasValuesPastMaxRows(ws);
  const merges = collectSheetMerges(ws, rows.length, width, truncatedCells);
  return {
    name: ws.name,
    hidden: ws.state !== "visible",
    rows,
    merges,
    truncatedRows,
    truncatedCols,
    truncatedCells,
  };
}

export async function parseWorkbook(input: SheetInput, maxCells = MAX_CELLS): Promise<SheetOutput> {
  // JSZip inflates a whole entry before it checks the declared size, and reads non-canonical
  // archives differently from a plain directory reader: prove the archive first (ruling R21)
  const verdict = verifyArchive(new Uint8Array(input.data), {
    entryMax: MAX_ENTRY_BYTES,
    totalMax: MAX_TOTAL_BYTES,
    maxEntries: MAX_ENTRIES,
  });
  if (!verdict.ok) return { sheets: [], error: verdict.reason };
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(input.data);
  } catch {
    // the renderer words the reason (zh / en) from the code
    return { sheets: [], error: "invalid" };
  }
  const budget = { remaining: maxCells };
  const sheets = wb.worksheets.map((ws) => extractWorksheet(ws, budget));
  return { sheets };
}

// the guard keeps the module importable from a test in a plain node process
if (typeof self !== "undefined") {
  serve<SheetInput, SheetOutput>(async (input) => ({ output: await parseWorkbook(input) }));
}
