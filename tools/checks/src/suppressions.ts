import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  isParseError,
  type Node,
  type ParsedFile,
  parseFile,
  stringValue,
  walk,
} from "@capybara-hq/plugin-tools/source";
import type { Finding } from "./finding.js";

const SCAN_ROOTS = ["plugins", "tools"] as const;
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  "out",
  "coverage",
  "fixtures",
  "reference",
]);
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/;
const SUPPRESSION_HINT_RE = /@ts-ignore|@ts-nocheck|@ts-expect-error|biome-ignore/;
const TEST_ONLY_HINT_RE =
  /(?:\?\.|\.)\s*only\b|\[\s*["'`]only["'`]\s*\]|\b(?:fit|fdescribe)\s*(?:\?\.)?\s*\(/;

const FOCUSED_SUITE_OBJECTS = new Set(["describe", "it", "test", "suite"]);
const FOCUSED_CALLEES = new Set(["fit", "fdescribe"]);
const MIN_REASON_LENGTH = 3;

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

function walkDir(dir: string, root: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkDir(join(dir, entry.name), root, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!SOURCE_EXT_RE.test(entry.name)) continue;
    if (entry.name.endsWith(".d.ts") || entry.name.endsWith(".generated.ts")) continue;
    out.push(toPosix(relative(root, join(dir, entry.name))));
  }
}

function listCandidateFiles(root: string): string[] {
  const files: string[] = [];
  for (const top of SCAN_ROOTS) {
    const dir = join(root, top);
    if (existsSync(dir)) walkDir(dir, root, files);
  }
  return files.sort();
}

function checkCommentLine(file: string, line: number, rawLine: string, out: Finding[]): void {
  // Strip leading comment markers (`*` in block comments, `/` in triple-slash directives).
  const trimmed = rawLine.replace(/^\s*(?:\*|\/+)?\s*/, "").trim();
  const tsIgnore = /^@ts-(ignore|nocheck)\b/.exec(trimmed);
  if (tsIgnore) {
    out.push({
      file,
      line,
      rule: "suppression-ts-ignore",
      message: `@ts-${tsIgnore[1]} is forbidden; fix the type error or use @ts-expect-error with a reason`,
    });
    return;
  }

  const tsExpect = /^@ts-expect-error\b(.*)$/.exec(trimmed);
  if (tsExpect) {
    const reason = (tsExpect[1] ?? "").replace(/^[:\-\s]+/, "").trim();
    if (reason.length < MIN_REASON_LENGTH) {
      out.push({
        file,
        line,
        rule: "suppression-ts-expect-error-reason",
        message: "@ts-expect-error must include an explanation of why the error is expected",
      });
    }
    return;
  }

  // Match biome-ignore, biome-ignore-all, and biome-ignore-start with optional `(option)` suffix.
  const biome = /^biome-ignore(?:-(?:all|start))?\s+([a-zA-Z0-9/_-]+)(?:\([^)]*\))?(.*)$/.exec(
    trimmed,
  );
  if (biome) {
    const rest = (biome[2] ?? "").trim();
    const reason = rest.startsWith(":") ? rest.slice(1).trim() : "";
    if (reason.length < MIN_REASON_LENGTH) {
      out.push({
        file,
        line,
        rule: "suppression-biome-reason",
        message: `biome-ignore (${biome[1]}) must include a ': <reason>' explanation`,
      });
    }
  }
}

function checkCommentSuppressions(file: string, parsed: ParsedFile, out: Finding[]): void {
  for (const comment of parsed.comments) {
    const startLine = parsed.lineOf(comment.start);
    const lines = comment.value.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      checkCommentLine(file, startLine + idx, lines[idx] ?? "", out);
    }
  }
}

function unwrapChain(node: Node): Node {
  if (node.type === "ChainExpression" && node.expression) {
    return unwrapChain(node.expression as Node);
  }
  return node;
}

function memberPropertyName(member: Node): string | null {
  const prop = member.property as Node | undefined;
  if (!prop) return null;
  if (member.computed) return stringValue(prop) ?? null;
  return prop.type === "Identifier" ? (prop.name as string) : null;
}

/**
 * Resolves focused Vitest/Jest calls, including chained modifiers such as
 * `it.concurrent.only(...)`, `it.each([...]).only(...)`, and `it.only.each([...])(...)`.
 */
function focusedTestLabel(calleeNode: Node): string | null {
  let cur = unwrapChain(calleeNode);
  if (cur.type === "Identifier" && FOCUSED_CALLEES.has(cur.name as string)) {
    return `${cur.name as string}()`;
  }

  let hasOnly = false;
  while (true) {
    cur = unwrapChain(cur);
    if (cur.type === "MemberExpression") {
      if (memberPropertyName(cur) === "only") hasOnly = true;
      const obj = cur.object as Node | undefined;
      if (!obj) return null;
      cur = obj;
      continue;
    }
    if (cur.type === "CallExpression") {
      const inner = cur.callee as Node | undefined;
      if (!inner) return null;
      cur = inner;
      continue;
    }
    break;
  }

  if (hasOnly && cur.type === "Identifier" && FOCUSED_SUITE_OBJECTS.has(cur.name as string)) {
    return `${cur.name as string}.only()`;
  }
  return null;
}

function checkTestOnlyCalls(file: string, parsed: ParsedFile, out: Finding[]): void {
  walk(parsed.program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee as Node | undefined;
    if (!callee || callee.type === "CallExpression") return;
    const label = focusedTestLabel(callee);
    if (!label) return;
    out.push({
      file,
      line: parsed.lineOf(node.start),
      rule: "test-only-forbidden",
      message: `Focused test call \`${label}\` skips sibling tests and must not be committed`,
    });
  });
}

/**
 * Checks TS/TSX files for forbidden TS suppression directives (ts-ignore, ts-nocheck),
 * unexplained ts-expect-error / biome-ignore directives, and focused test calls (`.only`).
 */
export function checkSuppressions(root: string): Finding[] {
  const findings: Finding[] = [];
  for (const rel of listCandidateFiles(root)) {
    const abs = join(root, rel);
    const src = readFileSync(abs, "utf8");
    const checkComments = SUPPRESSION_HINT_RE.test(src);
    const checkTests = TEST_FILE_RE.test(rel) && TEST_ONLY_HINT_RE.test(src);
    if (!checkComments && !checkTests) continue;
    const parsed = parseFile(abs, src);
    if (isParseError(parsed)) continue;
    if (checkComments) checkCommentSuppressions(rel, parsed, findings);
    if (checkTests) checkTestOnlyCalls(rel, parsed, findings);
  }
  return findings;
}
