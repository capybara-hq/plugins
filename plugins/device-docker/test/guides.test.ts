import { readFileSync } from "node:fs";
import { renderSetupGuide, validateSetupGuide } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import extension from "../src/index.js";

/** The super admin's setup guide `guides/docker-host.md` (place `extension-deployment`). */
const doc = (locale: "en" | "zh") =>
  readFileSync(
    new URL(`../guides/docker-host${locale === "zh" ? ".zh" : ""}.md`, import.meta.url),
    "utf8",
  );

describe("setup guide docker-host", () => {
  it("is valid in both languages", () => {
    expect(
      validateSetupGuide({
        id: "docker-host",
        place: "extension-deployment",
        en: doc("en"),
        zh: doc("zh"),
        pluginChecks: extension.permissions?.setupChecks ?? [],
      }),
    ).toEqual([]);
  });

  it.each(["en", "zh"] as const)("renders (%s) with the plugin's image tags", (locale) => {
    const r = renderSetupGuide(doc(locale), {
      place: "extension-deployment",
      mode: null,
      audience: "admin",
      values: { pluginName: "device-docker", pluginVersion: "0.1.0-rc.40" },
    });
    expect(r.title).toBeTruthy();
    const text = JSON.stringify(r.blocks);
    expect(text).toContain("ghcr.io/capybara-hq/capybara-sandbox:0.1.0-rc.40");
    expect(text).toContain("sandbox.dockerEngine.url");
  });
});
