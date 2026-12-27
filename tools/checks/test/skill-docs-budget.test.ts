import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkSkillDocsBudget,
  LOCAL_SKILL_DESCRIPTION_MAX,
  SKILL_MD_MAX_BYTES,
} from "../src/skill-docs-budget.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const dirs: string[] = [];

function skills(name: string, content: string, refs: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-budget-"));
  dirs.push(dir);
  const skillDir = join(dir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), content);
  for (const [rel, body] of Object.entries(refs)) {
    const dest = join(skillDir, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, body);
  }
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("checkSkillDocsBudget", () => {
  it("fails a SKILL.md over the progressive-disclosure byte limit", () => {
    const dir = skills(
      "big",
      `---\nname: big\ndescription: Short trigger.\n---\n\n${"x".repeat(SKILL_MD_MAX_BYTES)}\n`,
    );
    expect(checkSkillDocsBudget(dir).map((f) => f.rule)).toEqual(["skill-docs-budget"]);
  });

  it("fails a local skill whose description exceeds the local character budget", () => {
    const desc = "x".repeat(LOCAL_SKILL_DESCRIPTION_MAX + 1);
    const dir = skills("verbose", `---\nname: verbose\ndescription: ${desc}\n---\n\n# V\n`);
    expect(checkSkillDocsBudget(dir).map((f) => f.rule)).toEqual(["skill-docs-description-budget"]);
  });

  it("exempts synced skills from the local description budget", () => {
    const desc = "x".repeat(LOCAL_SKILL_DESCRIPTION_MAX + 50);
    const dir = skills(
      "synced",
      `---\nname: synced\ndescription: ${desc}\nmetadata:\n  source: capybara-hq/.github\n  version: v2.3.0\n---\n\n# S\n`,
    );
    expect(checkSkillDocsBudget(dir)).toEqual([]);
  });

  it("fails broken relative links in SKILL.md and references/*.md and ignores fenced/inline code", () => {
    const dir = skills(
      "linked",
      [
        "---",
        "name: linked",
        "description: Short trigger.",
        "---",
        "",
        "See [ok](references/ok.md#top), `[inline](references/inline.md)` and [missing](references/missing.md).",
        "````md",
        "```",
        "[ignored](references/ignored.md)",
        "```",
        "````",
      ].join("\n"),
      { "references/ok.md": "# Ok\n\nBack to [SKILL.md](../SKILL.md) and [broken](../nope.md).\n" },
    );
    const findings = checkSkillDocsBudget(dir);
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["skill-docs-broken-ref", 6],
      ["skill-docs-broken-ref", 3],
    ]);
  });

  it("does not exempt a non-official metadata.source from the local description budget", () => {
    const desc = "x".repeat(LOCAL_SKILL_DESCRIPTION_MAX + 50);
    const dir = skills(
      "fake-synced",
      `---\nname: fake-synced\ndescription: ${desc}\nmetadata:\n  source: someone/else\n---\n\n# F\n`,
    );
    expect(checkSkillDocsBudget(dir).map((f) => f.rule)).toEqual(["skill-docs-description-budget"]);
  });

  it("passes on the repository skills", () => {
    expect(checkSkillDocsBudget(join(repoRoot, ".agents/skills"))).toEqual([]);
  });
});
