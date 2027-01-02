import { readFileSync } from "node:fs";
import {
  EXTERNAL_NOTICE_CODES,
  EXTERNAL_REVIEW_KNOWN_MISSING,
  extensionDefinitionOf,
  externalReviewDigest,
  hostSdkProblem,
  parseExternalReview,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import extension from "../src/index.js";

const MIN_SDK_VERSION = "0.1.0-rc.167";
const PRE_CONTRACT_SDK_VERSION = "0.1.0-rc.166";

describe("local-agents SDK version floor for exact approval review", () => {
  it("pins extension.manifest.sdk, dependencies, and peerDependencies to the review contract floor", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const manifestSdk = extension.sdk;
    const defSdk = extensionDefinitionOf(extension).sdk;
    const depSdk = pkg.dependencies?.["@capybara-hq/plugin-sdk"];
    const peerSdk = pkg.peerDependencies?.["@capybara-hq/plugin-sdk"];

    expect(manifestSdk).toBeTypeOf("string");
    expect(defSdk).toBe(manifestSdk);
    expect(peerSdk).toBe(manifestSdk);
    expect(depSdk).toBe(manifestSdk);
    for (const range of [manifestSdk, depSdk, peerSdk]) {
      expect(range).not.toMatch(/^(?:file|link|portal|workspace):/);
    }
    expect(hostSdkProblem(manifestSdk, PRE_CONTRACT_SDK_VERSION)).toBeDefined();
    expect(hostSdkProblem(manifestSdk, MIN_SDK_VERSION)).toBeUndefined();
    expect(hostSdkProblem(manifestSdk, "0.1.0")).toBeUndefined();
  });

  it("runs against an SDK exporting the exact approval review contract", () => {
    expect(EXTERNAL_NOTICE_CODES).toContain("approval_unavailable");
    expect(EXTERNAL_REVIEW_KNOWN_MISSING).toEqual(["command", "cwd", "target", "diff", "scope"]);
    expect(typeof externalReviewDigest).toBe("function");
    expect(typeof parseExternalReview).toBe("function");
  });
});
