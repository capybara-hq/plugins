import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import type { Finding } from "./finding.js";

/**
 * Byte ceiling for each `.agents/skills/<name>/SKILL.md` entrypoint. Detailed sections belong in
 * `references/<topic>.md` linked from `SKILL.md` (progressive disclosure).
 */
export const SKILL_MD_MAX_BYTES = 20 * 1024;

/**
 * Character ceiling for frontmatter `description` on repository-local (non-synced) skills.
 * Synced skills (`metadata.source: capybara-hq/.github`) are governed by `capybara-hq/.github`.
 */
export const LOCAL_SKILL_DESCRIPTION_MAX = 400;

const SYNCED_SOURCE = "capybara-hq/.github";
const MD_LINK_RE = /(?<!!)\[(?:[^\]\\]|\\.|\[[^\]]*\])+\]\(([^)\s]+)\)/g;
const INLINE_CODE_RE = /`[^`]*`/g;

interface FrontmatterInfo {
  description: { value: string; line: number } | null;
  synced: boolean;
}

function parseFrontmatterInfo(lines: string[]): FrontmatterInfo {
  if (lines[0]?.trim() !== "---") return { description: null, synced: false };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end === -1) return { description: null, synced: false };
  let data: unknown;
  try {
    data = parse(lines.slice(1, end).join("\n"));
  } catch {
    return { description: null, synced: false };
  }
  const obj = data as { description?: unknown; metadata?: { source?: unknown } } | null;
  const synced = obj?.metadata?.source === SYNCED_SOURCE;
  const desc = obj?.description;
  if (typeof desc !== "string") return { description: null, synced };
  const idx = lines.findIndex((l, i) => i > 0 && i < end && l.startsWith("description:"));
  return { description: { value: desc, line: idx >= 0 ? idx + 1 : 1 }, synced };
}

function isRelativeDocTarget(raw: string): boolean {
  if (raw.startsWith("#") || raw.startsWith("/") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    return false;
  }
  return true;
}

interface FenceState {
  char: string;
  len: number;
}

function nextFenceState(
  line: string,
  fence: FenceState | null,
): { fence: FenceState | null; isFenceLine: boolean } {
  const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!fenceMatch?.[1]) return { fence, isFenceLine: false };
  const marker = fenceMatch[1];
  const char = marker[0] ?? "`";
  const rest = (fenceMatch[2] ?? "").trim();
  if (!fence) return { fence: { char, len: marker.length }, isFenceLine: true };
  if (char === fence.char && marker.length >= fence.len && rest === "") {
    return { fence: null, isFenceLine: true };
  }
  return { fence, isFenceLine: false };
}

function checkLineRelativeLinks(
  file: string,
  baseDir: string,
  line: string,
  lineNumber: number,
  findings: Finding[],
): void {
  const prose = line.replace(INLINE_CODE_RE, "");
  for (const match of prose.matchAll(MD_LINK_RE)) {
    const raw = match[1];
    if (!raw || !isRelativeDocTarget(raw)) continue;
    const target = raw.split("#")[0]?.split("?")[0] ?? "";
    if (!target) continue;
    if (!existsSync(resolve(baseDir, target))) {
      findings.push({
        rule: "skill-docs-broken-ref",
        file,
        line: lineNumber,
        message: `Broken relative skill link "${raw}": target "${target}" does not exist`,
      });
    }
  }
}

function checkRelativeLinks(file: string, lines: string[]): Finding[] {
  const findings: Finding[] = [];
  const baseDir = dirname(file);
  let fence: FenceState | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const updated = nextFenceState(line, fence);
    fence = updated.fence;
    if (updated.isFenceLine || fence) continue;
    checkLineRelativeLinks(file, baseDir, line, i + 1, findings);
  }
  return findings;
}

/**
 * Enforces progressive-disclosure byte limits, local frontmatter description budgets, and valid
 * relative links across every `<skillsDir>/<name>/SKILL.md` and its `references/*.md` files.
 */
export function checkSkillDocsBudget(skillsDir: string): Finding[] {
  if (!existsSync(skillsDir)) return [];
  const findings: Finding[] = [];
  const names = readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    const skillDir = join(skillsDir, name);
    const file = join(skillDir, "SKILL.md");
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > SKILL_MD_MAX_BYTES) {
      findings.push({
        rule: "skill-docs-budget",
        file,
        line: 1,
        message: `SKILL.md is ${bytes} bytes, over the progressive-disclosure budget of ${SKILL_MD_MAX_BYTES} bytes: move detailed topic sections into references/<topic>.md and link them from SKILL.md`,
      });
    }
    const lines = text.split(/\r?\n/);
    const fm = parseFrontmatterInfo(lines);
    if (!fm.synced && fm.description) {
      const length = [...fm.description.value].length;
      if (length > LOCAL_SKILL_DESCRIPTION_MAX) {
        findings.push({
          rule: "skill-docs-description-budget",
          file,
          line: fm.description.line,
          message: `Skill description is ${length} characters, over the local budget of ${LOCAL_SKILL_DESCRIPTION_MAX}: keep trigger keywords concise because every turn injects all skill descriptions`,
        });
      }
    }
    findings.push(...checkRelativeLinks(file, lines));
    const refsDir = join(skillDir, "references");
    if (existsSync(refsDir)) {
      for (const entry of readdirSync(refsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const refFile = join(refsDir, entry.name);
        findings.push(...checkRelativeLinks(refFile, readFileSync(refFile, "utf8").split(/\r?\n/)));
      }
    }
  }
  return findings;
}
