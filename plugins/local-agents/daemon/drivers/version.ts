import { olderThan } from "./process.js";

export const MIN_VERSIONS = { claude: "2.1", codex: "0.171" } as const;
const TESTED_UP_TO = { claude: "unverified", codex: "unverified" } as const;

export function dedicatedTestedUpTo(kind: "claude" | "codex"): string {
  return TESTED_UP_TO[kind];
}

export function versionStatus(testedUpTo: string, version: string | undefined) {
  if (!version) return "unknown";
  if (testedUpTo === "unverified") return "unverified";
  return olderThan(testedUpTo, version) ? "newer" : "verified";
}

export function versionNotice(testedUpTo: string, version: string | undefined) {
  const status = versionStatus(testedUpTo, version);
  return status === "verified" ? undefined : (`version_${status}` as const);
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
