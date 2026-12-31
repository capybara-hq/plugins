import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkSuppressions } from "../src/suppressions.js";

const tempDirs: string[] = [];

function makeFixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "capybara-plugins-suppressions-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("checkSuppressions", () => {
  it("reports forbidden TS directives and unexplained suppressions", () => {
    const dir = makeFixture({
      "plugins/demo/src/bad.ts": [
        "// @ts-nocheck",
        "/// @ts-ignore: triple-slash",
        "// @ts-expect-error",
        "// biome-ignore lint/suspicious/noExplicitAny",
        "// biome-ignore lint/suspicious/noExplicitAny: untyped vendor payload",
        "export const ok = 1;",
      ].join("\n"),
    });
    const findings = checkSuppressions(dir);
    expect(findings.map((f) => [f.line, f.rule])).toEqual([
      [1, "suppression-ts-ignore"],
      [2, "suppression-ts-ignore"],
      [3, "suppression-ts-expect-error-reason"],
      [4, "suppression-biome-reason"],
    ]);
  });

  it("forbids focused test calls while allowing unrelated .only() helpers", () => {
    const dir = makeFixture({
      "plugins/demo/test/focus.test.ts": [
        "describe.only('suite', () => {",
        "  it.concurrent.only('case', () => {});",
        "  fit('focused', () => {});",
        "  it('normal', () => { provider.only(); });",
        "});",
      ].join("\n"),
    });
    const findings = checkSuppressions(dir);
    expect(findings.map((f) => [f.line, f.rule])).toEqual([
      [1, "test-only-forbidden"],
      [2, "test-only-forbidden"],
      [3, "test-only-forbidden"],
    ]);
  });
});
