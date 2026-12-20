import { olderThan } from "./process.js";
/** A warning for a person is a refusal for an agent-initiated launch. */
export function versionWarning(
  d: { label: string; testedUpTo: string },
  version: string | undefined,
): string | undefined {
  if (d.testedUpTo === "unverified") return `${d.label} has not been tested with Capybara.`;
  if (!version) return `${d.label} did not report its version.`;
  if (olderThan(d.testedUpTo, version))
    return `${d.label} ${version} is newer than the version Capybara was tested with.`;
  return undefined;
}
