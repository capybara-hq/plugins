import { olderThan } from "./process.js";

const TESTED_UP_TO = { claude: "unverified", codex: "unverified" } as const;

export function dedicatedTestedUpTo(kind: "claude" | "codex"): string {
  return TESTED_UP_TO[kind];
}

export function versionStatus(testedUpTo: string, version: string | undefined) {
  if (testedUpTo === "unverified") return "unverified";
  if (!version) return "unknown";
  return olderThan(testedUpTo, version) ? "newer" : "verified";
}

/** A warning for a person is a refusal for an agent-initiated launch. */
export function versionWarning(
  d: { label: string; testedUpTo: string },
  version: string | undefined,
): string | undefined {
  const status = versionStatus(d.testedUpTo, version);
  if (status === "unverified") return `${d.label} has not been tested with Capybara.`;
  if (status === "unknown") return `${d.label} did not report its version.`;
  if (status === "newer")
    return `${d.label} ${version} is newer than the version Capybara was tested with.`;
  return undefined;
}
