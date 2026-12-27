import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isParseError, parseFile } from "@capybara-hq/plugin-tools/source";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CodeQualityBaseline,
  checkCodeQuality,
  computeCognitiveComplexity,
  DEFAULT_BASELINE_PATH,
  LINES_SHRINK_STEP,
  MAX_COGNITIVE_COMPLEXITY,
  MAX_FILE_LINES,
  writeBaseline,
} from "../src/code-quality.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const dirs: string[] = [];

function makeRepo(files: Record<string, string>, baseline?: CodeQualityBaseline): string {
  const dir = mkdtempSync(join(tmpdir(), "code-quality-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const dest = join(dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, "utf8");
  }
  if (baseline) {
    const baselineDest = join(dir, DEFAULT_BASELINE_PATH);
    mkdirSync(dirname(baselineDest), { recursive: true });
    writeFileSync(baselineDest, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  }
  return dir;
}

function linesOf(count: number): string {
  return `${Array.from({ length: count }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`;
}

/** Builds a function whose cognitive complexity exceeds MAX_COGNITIVE_COMPLEXITY. */
function complexFnSource(name = "tooComplex"): string {
  // 4 nested ifs inside a loop:
  // loop (+1), if (+2), if (+3), if (+4), if (+5) => 15, repeated twice => 30 > 25.
  const block = `
  for (const item of items) {
    if (item > 0) {
      if (item > 1) {
        if (item > 2) {
          if (item > 3) total += item;
        }
      }
    }
  }`;
  return `export function ${name}(items: number[]): number {\n  let total = 0;${block}${block}\n  return total;\n}\n`;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("checkCodeQuality", () => {
  it("fails a new file exceeding MAX_FILE_LINES", () => {
    const dir = makeRepo({ "plugins/demo/src/big.ts": linesOf(MAX_FILE_LINES + 1) });
    const findings = checkCodeQuality(dir);
    expect(findings.map((f) => f.rule)).toEqual(["code-quality-file-lines"]);
  });

  it("allows a new file right at MAX_FILE_LINES", () => {
    const dir = makeRepo({ "plugins/demo/src/exact.ts": linesOf(MAX_FILE_LINES) });
    expect(checkCodeQuality(dir)).toEqual([]);
  });

  it("fails a baselined file when its line count grows above the baseline", () => {
    const dir = makeRepo(
      { "plugins/demo/src/big.ts": linesOf(901) },
      { "plugins/demo/src/big.ts": { lines: 900 } },
    );
    expect(checkCodeQuality(dir).map((f) => f.rule)).toEqual(["code-quality-file-lines"]);
  });

  it("fails a function exceeding MAX_COGNITIVE_COMPLEXITY", () => {
    const dir = makeRepo({ "plugins/demo/src/complex.ts": complexFnSource() });
    const findings = checkCodeQuality(dir);
    expect(findings.map((f) => f.rule)).toEqual(["code-quality-complexity"]);
    expect(findings[0]?.message).toContain("tooComplex");
  });

  it("scores logical sequences, else-if, catch, switch, ternaries, and nested functions accurately", () => {
    const scoreOf = (code: string): number => {
      const parsed = parseFile("sample.ts", code);
      if (isParseError(parsed)) throw new Error(parsed.message);
      const body = parsed.program.body as { type: string }[];
      const fn = body[0];
      if (!fn) throw new Error("missing function");
      return computeCognitiveComplexity(fn as never);
    };

    // a && b && c -> +1, || d -> +1, ?? e -> +1 => 3
    expect(
      scoreOf(
        "function f(a: any, b: any, c: any, d: any, e: any) { return ((a && b && c) || d) ?? e; }",
      ),
    ).toBe(3);

    // if (+1, nest 0) -> else if (+1, nest 0) -> else (+1) => 3
    expect(
      scoreOf(
        "function f(x: number) { if (x > 1) return 1; else if (x > 0) return 0; else return -1; }",
      ),
    ).toBe(3);

    // Nested else-if inside a loop adds +1 (flat), not +1 + nesting:
    // for (+1, n=0) -> if (+2, n=1) -> else if (+1) -> else (+1) => 5
    expect(
      scoreOf(
        "function f(xs: number[]) { for (const x of xs) { if (x > 1) return 1; else if (x > 0) return 0; else return -1; } }",
      ),
    ).toBe(5);

    // Parenthesized same-operator logical chains count as 1: (a && b) && c => 1
    expect(scoreOf("function f(a: any, b: any, c: any) { return (a && b) && c; }")).toBe(1);

    // for (+1, nest 0) -> nested arrow (nest +1 => 2) -> switch (+3, nest 2) -> catch (+4? no, sibling at nest 2 => +3)
    // Wait: for (+1, n=0) -> body n=1 -> arrow (body n=2) -> if (+3, n=2) -> ternary (+4, n=3) => 1 + 3 + 4 = 8
    expect(
      scoreOf(
        "function f(xs: number[]) { for (const x of xs) { const g = (n: number) => { if (n > 0) return n > 1 ? 2 : 1; return 0; }; g(x); } }",
      ),
    ).toBe(8);

    // switch (+1, n=0) -> try/catch (+2, n=1) => 3
    expect(
      scoreOf(
        "function f(x: number) { switch (x) { case 1: try { return 1; } catch { return 0; } default: return 2; } }",
      ),
    ).toBe(3);

    expect(MAX_COGNITIVE_COMPLEXITY).toBe(25);
  });

  it("fails when a baselined file adds another overly complex function", () => {
    const dir = makeRepo(
      { "plugins/demo/src/complex.ts": `${complexFnSource("fnA")}\n${complexFnSource("fnB")}` },
      { "plugins/demo/src/complex.ts": { complexFunctions: 1 } },
    );
    expect(checkCodeQuality(dir).map((f) => f.rule)).toEqual(["code-quality-complexity"]);
  });

  it("fails nested ternaries and allows flat ternaries", () => {
    const dir = makeRepo({
      "plugins/demo/src/flat.ts": "export const x = (a: boolean) => (a ? 1 : 2);\n",
      "plugins/demo/src/nested.ts":
        "export const y = (a: boolean, b: boolean) => (a ? (b ? 1 : 2) : 3);\n",
    });
    const findings = checkCodeQuality(dir);
    expect(findings.map((f) => [f.rule, f.file.endsWith("nested.ts")])).toEqual([
      ["code-quality-nested-ternary", true],
    ]);
  });

  it("fails stale baseline when a baselined file no longer exists", () => {
    const dir = makeRepo({}, { "plugins/demo/src/deleted.ts": { complexFunctions: 1 } });
    const findings = checkCodeQuality(dir);
    expect(findings.map((f) => f.rule)).toEqual(["code-quality-baseline-stale"]);
    expect(findings[0]?.message).toContain("file no longer exists");
  });

  it("fails stale baseline when a file drops to or below MAX_FILE_LINES", () => {
    const dir = makeRepo(
      { "plugins/demo/src/shrunk.ts": linesOf(MAX_FILE_LINES) },
      { "plugins/demo/src/shrunk.ts": { lines: MAX_FILE_LINES + 10 } },
    );
    const findings = checkCodeQuality(dir);
    expect(findings.map((f) => f.rule)).toEqual(["code-quality-baseline-stale"]);
    expect(findings[0]?.message).toContain(`<= ${MAX_FILE_LINES}`);
  });

  it("fails stale baseline when a baselined file shrinks by at least 50 lines", () => {
    const dir = makeRepo(
      { "plugins/demo/src/shrunk.ts": linesOf(900) },
      { "plugins/demo/src/shrunk.ts": { lines: 900 + LINES_SHRINK_STEP } },
    );
    const findings = checkCodeQuality(dir);
    expect(findings.map((f) => f.rule)).toEqual(["code-quality-baseline-stale"]);
    expect(findings[0]?.message).toContain("shrank");
  });

  it("fails stale baseline when complexFunctions or nestedTernaries decrease", () => {
    const dir = makeRepo(
      {
        "plugins/demo/src/cleaner-c.ts": "export const ok = 1;\n",
        "plugins/demo/src/cleaner-t.ts": "export const ok = 1;\n",
      },
      {
        "plugins/demo/src/cleaner-c.ts": { complexFunctions: 1 },
        "plugins/demo/src/cleaner-t.ts": { nestedTernaries: 2 },
      },
    );
    const findings = checkCodeQuality(dir);
    expect(findings.map((f) => f.rule)).toEqual([
      "code-quality-baseline-stale",
      "code-quality-baseline-stale",
    ]);
  });

  it("skips test, generated, declaration, fixture, dist, and host-rules files", () => {
    const bad = `${linesOf(MAX_FILE_LINES + 5)}${complexFnSource()}export const t = 1 ? (2 ? 3 : 4) : 5;\n`;
    const dir = makeRepo({
      "plugins/demo/test/a.ts": bad,
      "plugins/demo/tests/b.ts": bad,
      "plugins/demo/fixtures/c.ts": bad,
      "plugins/demo/dist/d.js": bad,
      "plugins/demo/src/e.test.ts": bad,
      "plugins/demo/src/f.spec.ts": bad,
      "plugins/demo/src/g.d.ts": linesOf(MAX_FILE_LINES + 5),
      "plugins/demo/src/h.generated.ts": bad,
      "plugins/demo/ui/bundle.mjs": bad,
      "plugins/demo/dist-ui/bundle.js": bad,
      "plugins/device-docker/egress-proxy/host-rules.mjs": bad,
    });
    expect(checkCodeQuality(dir)).toEqual([]);
  });

  it("allows ternaries inside JSX props and callbacks, and propagates parse errors", () => {
    const ok = makeRepo({
      "plugins/demo/src/view.tsx":
        'export const view = (a: boolean, b: boolean, xs: number[]) => a ? <div data-tone={b ? "on" : "off"} /> : xs.map((x) => (x > 0 ? x : 0));\n',
    });
    expect(checkCodeQuality(ok)).toEqual([]);

    const broken = makeRepo({
      "plugins/demo/src/broken.ts": "export function broken( { return 1;\n",
    });
    expect(checkCodeQuality(broken).map((f) => f.rule)).toEqual(["parse-error"]);
  });

  it("writes a sorted baseline that passes subsequent checks", () => {
    const dir = makeRepo({
      "tools/z/src/z.ts": "export const z = (a: boolean, b: boolean) => (a ? (b ? 1 : 2) : 3);\n",
      "plugins/a/src/a.ts": `${linesOf(820)}${complexFnSource()}`,
    });
    const baselinePath = join(dir, DEFAULT_BASELINE_PATH);
    mkdirSync(dirname(baselinePath), { recursive: true });
    const written = writeBaseline(dir, baselinePath);
    expect(Object.keys(written)).toEqual(["plugins/a/src/a.ts", "tools/z/src/z.ts"]);
    expect(JSON.parse(readFileSync(baselinePath, "utf8"))).toEqual(written);
    expect(checkCodeQuality(dir, baselinePath)).toEqual([]);
  });

  it("passes on the repository root with its checked-in baseline", () => {
    expect(checkCodeQuality(repoRoot)).toEqual([]);
  });
});
