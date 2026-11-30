import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkPluginDescriptions } from "../src/plugin-descriptions.js";

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway repository root with `plugins/<name>/.capybara-plugin/plugin.json` files. */
function repo(plugins: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "plugin-descriptions-"));
  roots.push(root);
  for (const [name, manifest] of Object.entries(plugins)) {
    const dir = join(root, "plugins", name, ".capybara-plugin");
    mkdirSync(dir, { recursive: true });
    const content = typeof manifest === "string" ? manifest : JSON.stringify(manifest, null, 2);
    writeFileSync(join(dir, "plugin.json"), content);
  }
  return root;
}

describe("checkPluginDescriptions", () => {
  it("accepts a localized description without contract names", () => {
    const root = repo({
      anthropic: {
        name: "anthropic",
        description: {
          zh: "接入 Anthropic 的 Claude 模型。",
          en: "Use Anthropic's Claude models.",
        },
      },
    });
    expect(checkPluginDescriptions(root)).toEqual([]);
  });

  it("fails when description is a plain string", () => {
    const root = repo({
      anthropic: {
        name: "anthropic",
        description: "Use Anthropic's Claude models.",
      },
    });
    expect(checkPluginDescriptions(root).map((f) => f.rule)).toEqual([
      "plugin-description-localized",
    ]);
  });

  it("fails when description is missing or omits zh or en", () => {
    const missing = repo({ a: { name: "a" } });
    expect(checkPluginDescriptions(missing).map((f) => f.rule)).toEqual([
      "plugin-description-localized",
    ]);

    const onlyEn = repo({ a: { name: "a", description: { en: "Hello." } } });
    expect(checkPluginDescriptions(onlyEn).map((f) => f.rule)).toEqual([
      "plugin-description-localized",
    ]);

    const blankZh = repo({ a: { name: "a", description: { zh: "   ", en: "Hello." } } });
    expect(checkPluginDescriptions(blankZh).map((f) => f.rule)).toEqual([
      "plugin-description-localized",
    ]);
  });

  it("fails when zh or en contains a versioned extension-point id", () => {
    const root = repo({
      ark: {
        name: "ark",
        description: {
          zh: "火山方舟模型（model-provider@2）。",
          en: "Volcengine Ark models (model-provider@2).",
        },
      },
      jina: {
        name: "jina",
        description: {
          zh: "让智能体搜索网页。",
          en: "Web search (web-search@1).",
        },
      },
    });
    const findings = checkPluginDescriptions(root);
    expect(findings.map((f) => f.rule)).toEqual([
      "plugin-description-contract",
      "plugin-description-contract",
      "plugin-description-contract",
    ]);
  });

  it("fails when description mentions unversioned contract names", () => {
    const root = repo({
      a: {
        name: "a",
        description: {
          zh: "接入 model-provider 服务。",
          en: "A device-provider plugin.",
        },
      },
      b: {
        name: "b",
        description: {
          zh: "MCP 连接器。",
          en: "Uses connector@ for MCP.",
        },
      },
    });
    expect(checkPluginDescriptions(root).map((f) => f.rule)).toEqual([
      "plugin-description-contract",
      "plugin-description-contract",
      "plugin-description-contract",
    ]);
  });

  it("fails when plugin.json is not valid JSON", () => {
    const root = repo({ broken: "{not valid json" });
    expect(checkPluginDescriptions(root).map((f) => f.rule)).toEqual([
      "plugin-description-manifest",
    ]);
  });
});
