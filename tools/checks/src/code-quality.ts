import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  isParseError,
  type Node,
  type ParsedFile,
  parseFile,
} from "@capybara-hq/plugin-tools/source";
import type { Finding } from "./finding.js";

/** Maximum allowed lines for any non-baselined source file. */
export const MAX_FILE_LINES = 800;

/** Maximum allowed Sonar/Biome cognitive complexity for any function. */
export const MAX_COGNITIVE_COMPLEXITY = 25;

/** Line reduction threshold at which a baselined file's line entry becomes stale. */
export const LINES_SHRINK_STEP = 50;

/** Repo-relative path to the checked-in shrinking baseline. */
export const DEFAULT_BASELINE_PATH = "tools/checks/code-quality-baseline.json";

export interface BaselineEntry {
  lines?: number;
  complexFunctions?: number;
  nestedTernaries?: number;
}

export type CodeQualityBaseline = Record<string, BaselineEntry>;

export interface ComplexFunctionInfo {
  name: string;
  line: number;
  complexity: number;
}

export interface FileMetrics {
  lines: number;
  complexFunctions: ComplexFunctionInfo[];
  nestedTernaryLines: number[];
}

const SCAN_ROOTS = ["plugins", "tools"] as const;
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", "test", "tests", "fixtures"]);
const SKIP_REL_DIRS = /^plugins\/[^/]+\/(?:ui|dist-ui)$/;
const SKIP_FILES = new Set(["plugins/device-docker/egress-proxy/host-rules.mjs"]);
const SKIP_FILE_PATTERNS = [/\.test\.[^/]+$/, /\.spec\.[^/]+$/, /\.d\.ts$/, /\.generated\.[^/]+$/];
const WRAPPER_EXPR_TYPES = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

const FUNCTION_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const LOOP_TYPES = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

const LOGICAL_OPS = new Set(["&&", "||", "??"]);

const IGNORED_TYPE_NODES = new Set([
  "TSTypeAnnotation",
  "TSTypeAliasDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeParameterDeclaration",
  "TSTypeParameterInstantiation",
]);

function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function toPosixRelative(rootDir: string, absPath: string): string {
  const rel = relative(rootDir, absPath);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

function isSkippedFile(relPath: string, fileName: string): boolean {
  if (SKIP_FILES.has(relPath)) return true;
  if (!SOURCE_EXT.test(fileName)) return true;
  return SKIP_FILE_PATTERNS.some((re) => re.test(fileName));
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function unwrapExpression(value: unknown): Node | null {
  let cur: unknown = value;
  while (isNode(cur) && WRAPPER_EXPR_TYPES.has(cur.type)) {
    cur = cur.expression;
  }
  return isNode(cur) ? cur : null;
}

/** Lists all non-test, non-generated JS/TS files under `plugins/` and `tools/`, sorted by path. */
export function listCodeQualityFiles(rootDir: string): string[] {
  const files: string[] = [];

  const visit = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareAscii(a.name, b.name),
    );
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".capybara-pack-")) continue;
        if (SKIP_REL_DIRS.test(toPosixRelative(rootDir, fullPath))) continue;
        visit(fullPath);
      } else if (entry.isFile()) {
        const relPath = toPosixRelative(rootDir, fullPath);
        if (!isSkippedFile(relPath, entry.name)) files.push(fullPath);
      }
    }
  };

  for (const root of SCAN_ROOTS) {
    const dir = join(rootDir, root);
    if (existsSync(dir)) visit(dir);
  }
  return files.sort((a, b) =>
    compareAscii(toPosixRelative(rootDir, a), toPosixRelative(rootDir, b)),
  );
}

/** Counts source lines (matching `wc -l` when trailing newline is present). */
export function countLines(source: string): number {
  if (source.length === 0) return 0;
  const parts = source.split("\n");
  return source.endsWith("\n") ? parts.length - 1 : parts.length;
}

function identifierOrLiteralName(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (
    node.type === "Literal" &&
    (typeof node.value === "string" || typeof node.value === "number")
  ) {
    return String(node.value);
  }
  return undefined;
}

function functionDisplayName(fnNode: Node, parent: Node | null): string {
  const ownName = identifierOrLiteralName(fnNode.id);
  if (ownName) return ownName;
  if (parent) {
    if (parent.type === "VariableDeclarator") {
      const idName = identifierOrLiteralName(parent.id);
      if (idName) return idName;
    }
    if (parent.type === "MethodDefinition" || parent.type === "Property") {
      const keyName = identifierOrLiteralName(parent.key);
      if (keyName) return keyName;
    }
    if (parent.type === "PropertyDefinition") {
      const keyName = identifierOrLiteralName(parent.key);
      if (keyName) return keyName;
    }
  }
  return "<anonymous>";
}

function forEachChildValue(node: Node, visit: (child: Node) => void, skipKeys?: Set<string>): void {
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (skipKeys?.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) visit(item);
      }
    } else if (isNode(value)) {
      visit(value);
    }
  }
}

const LOOP_BODY_SKIP = new Set(["body"]);

interface ComplexityState {
  score: number;
}

function visitComplexityChild(
  value: unknown,
  nesting: number,
  logicalOp: string | null,
  state: ComplexityState,
): void {
  if (Array.isArray(value)) {
    for (const item of value) visitComplexityChild(item, nesting, logicalOp, state);
    return;
  }
  if (isNode(value)) visitComplexityNode(value, nesting, logicalOp, state);
}

function visitComplexityIf(
  node: Node,
  nesting: number,
  state: ComplexityState,
  isElseIf = false,
): void {
  state.score += isElseIf ? 1 : 1 + nesting;
  visitComplexityChild(node.test, nesting, null, state);
  visitComplexityChild(node.consequent, nesting + 1, null, state);
  const alt = node.alternate;
  if (!isNode(alt)) return;
  if (alt.type === "IfStatement") {
    visitComplexityIf(alt, nesting, state, true);
  } else {
    state.score += 1;
    visitComplexityNode(alt, nesting + 1, null, state);
  }
}

function visitComplexityBranch(
  node: Node,
  nesting: number,
  logicalOp: string | null,
  state: ComplexityState,
): boolean {
  if (node.type === "IfStatement") {
    visitComplexityIf(node, nesting, state);
    return true;
  }
  if (LOOP_TYPES.has(node.type)) {
    state.score += 1 + nesting;
    forEachChildValue(node, (c) => visitComplexityNode(c, nesting, null, state), LOOP_BODY_SKIP);
    visitComplexityChild(node.body, nesting + 1, null, state);
    return true;
  }
  if (node.type === "SwitchStatement") {
    state.score += 1 + nesting;
    visitComplexityChild(node.discriminant, nesting, null, state);
    visitComplexityChild(node.cases, nesting + 1, null, state);
    return true;
  }
  if (node.type === "CatchClause") {
    state.score += 1 + nesting;
    visitComplexityChild(node.param, nesting, null, state);
    visitComplexityChild(node.body, nesting + 1, null, state);
    return true;
  }
  if (node.type === "ConditionalExpression") {
    state.score += 1 + nesting;
    visitComplexityChild(node.test, nesting, null, state);
    visitComplexityChild(node.consequent, nesting + 1, null, state);
    visitComplexityChild(node.alternate, nesting + 1, null, state);
    return true;
  }
  if (node.type === "LogicalExpression") {
    const op = typeof node.operator === "string" ? node.operator : "";
    if (LOGICAL_OPS.has(op)) {
      if (op !== logicalOp) state.score += 1;
      visitComplexityChild(node.left, nesting, op, state);
      visitComplexityChild(node.right, nesting, op, state);
      return true;
    }
  }
  return false;
}

function visitComplexityNode(
  node: Node,
  nesting: number,
  logicalOp: string | null,
  state: ComplexityState,
): void {
  if (IGNORED_TYPE_NODES.has(node.type)) return;
  if (node.type === "ParenthesizedExpression") {
    visitComplexityChild(node.expression, nesting, logicalOp, state);
    return;
  }
  if (visitComplexityBranch(node, nesting, logicalOp, state)) return;
  if (FUNCTION_TYPES.has(node.type)) {
    visitComplexityChild(node.params, nesting + 1, null, state);
    visitComplexityChild(node.body, nesting + 1, null, state);
    return;
  }
  forEachChildValue(node, (c) => visitComplexityNode(c, nesting, null, state));
}

/** Computes standard Sonar/Biome cognitive complexity for a single function-like AST node. */
export function computeCognitiveComplexity(fnNode: Node): number {
  const state: ComplexityState = { score: 0 };
  visitComplexityChild(fnNode.params, 0, null, state);
  visitComplexityChild(fnNode.body, 0, null, state);
  return state.score;
}

function collectFileAstMetrics(parsed: ParsedFile): {
  complexFunctions: ComplexFunctionInfo[];
  nestedTernaryLines: number[];
} {
  const complexFunctions: ComplexFunctionInfo[] = [];
  const nestedTernaryLines: number[] = [];

  const walkAst = (node: Node, parent: Node | null): void => {
    if (IGNORED_TYPE_NODES.has(node.type)) return;

    if (FUNCTION_TYPES.has(node.type)) {
      const complexity = computeCognitiveComplexity(node);
      if (complexity > MAX_COGNITIVE_COMPLEXITY) {
        complexFunctions.push({
          name: functionDisplayName(node, parent),
          line: parsed.lineOf(node.start),
          complexity,
        });
      }
    }

    if (node.type === "ConditionalExpression") {
      for (const branch of [node.test, node.consequent, node.alternate]) {
        const inner = unwrapExpression(branch);
        if (inner?.type === "ConditionalExpression") {
          nestedTernaryLines.push(parsed.lineOf(inner.start));
        }
      }
    }

    forEachChildValue(node, (child) => walkAst(child, node));
  };

  walkAst(parsed.program, null);
  return { complexFunctions, nestedTernaryLines };
}

/** Measures line count, overly complex functions, and nested ternaries for one file. */
export function measureFile(file: string, givenSource?: string): FileMetrics | Finding {
  const source = givenSource ?? readFileSync(file, "utf8");
  const parsed = parseFile(file, source);
  if (isParseError(parsed)) return parsed;
  const { complexFunctions, nestedTernaryLines } = collectFileAstMetrics(parsed);
  return {
    lines: countLines(source),
    complexFunctions,
    nestedTernaryLines,
  };
}

function toBaselineEntry(metrics: FileMetrics): BaselineEntry | null {
  const entry: BaselineEntry = {};
  if (metrics.lines > MAX_FILE_LINES) entry.lines = metrics.lines;
  if (metrics.complexFunctions.length > 0) entry.complexFunctions = metrics.complexFunctions.length;
  if (metrics.nestedTernaryLines.length > 0)
    entry.nestedTernaries = metrics.nestedTernaryLines.length;
  return Object.keys(entry).length > 0 ? entry : null;
}

/** Builds a fresh baseline map from the current repository files, sorted by repo-relative path. */
export function buildBaseline(rootDir: string): CodeQualityBaseline {
  const baseline: CodeQualityBaseline = {};
  for (const absPath of listCodeQualityFiles(rootDir)) {
    const metrics = measureFile(absPath);
    if ("rule" in metrics) {
      throw new Error(`Failed to parse ${absPath}: ${metrics.message}`);
    }
    const entry = toBaselineEntry(metrics);
    if (entry) baseline[toPosixRelative(rootDir, absPath)] = entry;
  }
  return baseline;
}

/** Writes a tightened baseline JSON file to disk and returns the generated baseline. */
export function writeBaseline(
  rootDir: string,
  baselinePath = join(rootDir, DEFAULT_BASELINE_PATH),
): CodeQualityBaseline {
  const baseline = buildBaseline(rootDir);
  mkdirSync(dirname(baselinePath), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  return baseline;
}

function loadBaseline(baselinePath: string): CodeQualityBaseline {
  if (!existsSync(baselinePath)) return {};
  return JSON.parse(readFileSync(baselinePath, "utf8")) as CodeQualityBaseline;
}

function checkFileAgainstBaseline(
  absPath: string,
  relPath: string,
  metrics: FileMetrics,
  entry: BaselineEntry | undefined,
  baselinePath: string,
): Finding[] {
  const findings: Finding[] = [];
  const lineLimit = entry?.lines ?? MAX_FILE_LINES;
  const complexityLimit = entry?.complexFunctions ?? 0;
  const ternaryLimit = entry?.nestedTernaries ?? 0;

  if (metrics.lines > lineLimit) {
    findings.push({
      file: absPath,
      line: 1,
      rule: "code-quality-file-lines",
      message: entry?.lines
        ? `has ${metrics.lines} lines, exceeding baseline limit ${entry.lines} (target <= ${MAX_FILE_LINES})`
        : `has ${metrics.lines} lines, exceeding limit ${MAX_FILE_LINES}`,
    });
  }

  if (metrics.complexFunctions.length > complexityLimit) {
    const summary = metrics.complexFunctions
      .map((fn) => `${fn.name}@L${fn.line} (${fn.complexity})`)
      .join(", ");
    findings.push({
      file: absPath,
      line: metrics.complexFunctions[0]?.line ?? 1,
      rule: "code-quality-complexity",
      message:
        complexityLimit > 0
          ? `has ${metrics.complexFunctions.length} function(s) with cognitive complexity > ${MAX_COGNITIVE_COMPLEXITY}, exceeding baseline ${complexityLimit}: ${summary}`
          : `has ${metrics.complexFunctions.length} function(s) with cognitive complexity > ${MAX_COGNITIVE_COMPLEXITY}: ${summary}`,
    });
  }

  if (metrics.nestedTernaryLines.length > ternaryLimit) {
    findings.push({
      file: absPath,
      line: metrics.nestedTernaryLines[0] ?? 1,
      rule: "code-quality-nested-ternary",
      message:
        ternaryLimit > 0
          ? `has ${metrics.nestedTernaryLines.length} nested ternary expression(s), exceeding baseline ${ternaryLimit}`
          : `has ${metrics.nestedTernaryLines.length} nested ternary expression(s); extract helper or use if/else`,
    });
  }

  if (entry) {
    checkBaselineStaleness(relPath, metrics, entry, baselinePath, findings);
  }

  return findings;
}

function checkBaselineStaleness(
  relPath: string,
  metrics: FileMetrics,
  entry: BaselineEntry,
  baselinePath: string,
  findings: Finding[],
): void {
  const reasons: string[] = [];

  if (entry.lines !== undefined) {
    if (metrics.lines <= MAX_FILE_LINES) {
      reasons.push(`lines dropped to ${metrics.lines} (<= ${MAX_FILE_LINES}; remove lines entry)`);
    } else if (metrics.lines <= entry.lines - LINES_SHRINK_STEP) {
      reasons.push(
        `lines shrank from ${entry.lines} to ${metrics.lines} (>= ${LINES_SHRINK_STEP} lines smaller)`,
      );
    }
  }

  if (
    entry.complexFunctions !== undefined &&
    (entry.complexFunctions <= 0 || metrics.complexFunctions.length < entry.complexFunctions)
  ) {
    reasons.push(
      `complexFunctions dropped from ${entry.complexFunctions} to ${metrics.complexFunctions.length}`,
    );
  }

  if (
    entry.nestedTernaries !== undefined &&
    (entry.nestedTernaries <= 0 || metrics.nestedTernaryLines.length < entry.nestedTernaries)
  ) {
    reasons.push(
      `nestedTernaries dropped from ${entry.nestedTernaries} to ${metrics.nestedTernaryLines.length}`,
    );
  }

  if (Object.keys(entry).length === 0) {
    reasons.push("entry is empty");
  }

  if (reasons.length > 0) {
    findings.push({
      file: baselinePath,
      line: 1,
      rule: "code-quality-baseline-stale",
      message: `${relPath}: ${reasons.join("; ")} — run \`pnpm check:code-quality -- --write-baseline\` to tighten`,
    });
  }
}

/** Runs the shrinking-baseline code-quality check over `plugins/` and `tools/`. */
export function checkCodeQuality(
  rootDir: string,
  baselinePath = join(rootDir, DEFAULT_BASELINE_PATH),
): Finding[] {
  const baseline = loadBaseline(baselinePath);
  const findings: Finding[] = [];
  const seen = new Set<string>();

  for (const absPath of listCodeQualityFiles(rootDir)) {
    const relPath = toPosixRelative(rootDir, absPath);
    seen.add(relPath);
    const metrics = measureFile(absPath);
    if ("rule" in metrics) {
      findings.push(metrics);
      continue;
    }
    findings.push(
      ...checkFileAgainstBaseline(absPath, relPath, metrics, baseline[relPath], baselinePath),
    );
  }

  for (const relPath of Object.keys(baseline).sort()) {
    if (!seen.has(relPath)) {
      findings.push({
        file: baselinePath,
        line: 1,
        rule: "code-quality-baseline-stale",
        message: `${relPath}: file no longer exists — run \`pnpm check:code-quality -- --write-baseline\` to tighten`,
      });
    }
  }

  return findings;
}
