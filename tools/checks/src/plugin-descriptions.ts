import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "./finding.js";

/**
 * Developer-facing extension-point / contract patterns that must not appear in admin-facing
 * plugin descriptions.
 */
export const CONTRACT_PATTERNS: readonly RegExp[] = [
  /@\d/,
  /\b(?:model-provider|device-provider|push-provider|object-store|identity-source|trigger-source)\b/i,
  /\bconnector@/i,
];

function lineOf(text: string, pattern: RegExp, fromLine = 1): number {
  const lines = text.split(/\r?\n/);
  for (let i = Math.max(0, fromLine - 1); i < lines.length; i += 1) {
    if (pattern.test(lines[i] ?? "")) return i + 1;
  }
  return fromLine;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchContract(text: string): string | null {
  for (const pattern of CONTRACT_PATTERNS) {
    const match = pattern.exec(text);
    if (match !== null) return match[0];
  }
  return null;
}

/**
 * Checks every plugin's `.capybara-plugin/plugin.json` description:
 *
 * - `description` must be a localized object `{ zh, en }` with non-empty strings for both locales;
 * - neither `zh` nor `en` may contain developer contract names or versioned extension-point ids
 *   (such as `model-provider@2`, `connector@1`, `device-provider`, etc.).
 */
export function checkPluginDescriptions(root: string): Finding[] {
  const pluginsDir = join(root, "plugins");
  if (!existsSync(pluginsDir)) return [];
  const findings: Finding[] = [];

  for (const entry of readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory()) continue;
    const manifestFile = join(pluginsDir, entry.name, ".capybara-plugin/plugin.json");
    if (!existsSync(manifestFile)) continue;

    const manifestText = readFileSync(manifestFile, "utf8");
    let manifest: { description?: unknown };
    try {
      manifest = JSON.parse(manifestText) as { description?: unknown };
    } catch {
      findings.push({
        file: manifestFile,
        line: 1,
        rule: "plugin-description-manifest",
        message: "plugin.json is not valid JSON, so its description cannot be checked.",
      });
      continue;
    }

    const descriptionLine = lineOf(manifestText, /"description"\s*:/);
    const description = manifest.description;
    if (!isRecord(description)) {
      findings.push({
        file: manifestFile,
        line: descriptionLine,
        rule: "plugin-description-localized",
        message:
          'plugin.json description must be a localized object { "zh": "...", "en": "..." } with non-empty strings.',
      });
      continue;
    }

    for (const locale of ["zh", "en"] as const) {
      const value = description[locale];
      if (typeof value !== "string" || value.trim() === "") {
        findings.push({
          file: manifestFile,
          line: descriptionLine,
          rule: "plugin-description-localized",
          message: `plugin.json description.${locale} must be a non-empty string.`,
        });
        continue;
      }

      const hit = matchContract(value);
      if (hit !== null) {
        findings.push({
          file: manifestFile,
          line: lineOf(manifestText, new RegExp(`"${locale}"\\s*:`), descriptionLine),
          rule: "plugin-description-contract",
          message: `plugin.json description.${locale} must not mention contract or extension-point names (matched "${hit}").`,
        });
      }
    }
  }

  return findings;
}
