import { readFileSync } from "node:fs";
import {
  EXTERNAL_NOTICE_CODES,
  EXTERNAL_REVIEW_KNOWN_MISSING,
  extensionDefinitionOf,
  externalReviewDigest,
  parseExternalReview,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import extension from "../src/index.js";

const MIN_SDK_VERSION = "0.1.0-rc.167";
const PRE_CONTRACT_SDK_VERSION = "0.1.0-rc.166";

interface ParsedRc {
  major: number;
  minor: number;
  patch: number;
  rc: number | null;
}

function parseVersion(raw: string): ParsedRc {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(raw);
  if (!m) throw new Error(`Unsupported version format: ${raw}`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    rc: m[4] === undefined ? null : Number(m[4]),
  };
}

function compareVersions(a: ParsedRc, b: ParsedRc): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.rc === null && b.rc === null) return 0;
  if (a.rc === null) return 1;
  if (b.rc === null) return -1;
  return a.rc - b.rc;
}

function satisfiesCaretRange(version: string, range: string): boolean {
  if (!range.startsWith("^")) return false;
  const floor = parseVersion(range.slice(1));
  const candidate = parseVersion(version);
  if (candidate.major !== floor.major) return false;
  if (floor.major === 0 && candidate.minor !== floor.minor) return false;
  return compareVersions(candidate, floor) >= 0;
}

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
    expect(satisfiesCaretRange(PRE_CONTRACT_SDK_VERSION, manifestSdk)).toBe(false);
    expect(satisfiesCaretRange(MIN_SDK_VERSION, manifestSdk)).toBe(true);
    expect(satisfiesCaretRange("0.1.0", manifestSdk)).toBe(true);
  });

  it("runs against an SDK exporting the exact approval review contract", () => {
    expect(EXTERNAL_NOTICE_CODES).toContain("approval_unavailable");
    expect(EXTERNAL_REVIEW_KNOWN_MISSING).toEqual(["command", "cwd", "target", "diff", "scope"]);
    expect(typeof externalReviewDigest).toBe("function");
    expect(typeof parseExternalReview).toBe("function");
  });
});
