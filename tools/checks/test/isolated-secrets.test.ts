import { fileURLToPath } from "node:url";
import { checkPluginPack } from "@capybara-hq/plugin-tools";
import { describe, expect, it } from "vitest";

// Core 3.3a: the isolated tier hands an extension no secret value, and a revision whose secret
// config field no reviewed broker names (a credential placement, push delivery, an identity
// policy) is forced into full access (`execution.config.secret-unbrokered:<field>`). The official
// plugins below hold secrets and must stay where they run: each secret is brokered, its secret
// mark agrees between the manifest and the config schema, and the kernel's own decision (the
// `perm-execution` finding `capybara-plugin check` prints) is unchanged.

const dir = (name: string) => fileURLToPath(new URL(`../../../plugins/${name}`, import.meta.url));

async function execution(name: string) {
  const findings = await checkPluginPack([dir(name)]);
  const failures = findings.filter((f) => f.severity !== "warning");
  return {
    failures,
    execution: findings.find((f) => f.rule === "perm-execution")?.message,
    secretMarks: findings.filter((f) => f.rule === "perm-secret-mark"),
  };
}

describe("official plugins with secrets keep their execution under the brokered-secret rule", () => {
  it.each(["google", "push-apns", "push-fcm", "push-jpush"])(
    "%s still runs isolated: every secret is brokered",
    async (name) => {
      const result = await execution(name);
      expect(result.failures).toEqual([]);
      expect(result.secretMarks).toEqual([]);
      expect(result.execution).toBe("Execution: server: isolated");
    },
  );

  it("jina is forced only by its web-fetch point, never by its key (both operations placed)", async () => {
    const result = await execution("jina");
    expect(result.failures).toEqual([]);
    expect(result.secretMarks).toEqual([]);
    expect(result.execution).toBe(
      "Execution: server: full access (forced by execution.provider.unsupported:web-fetch@1)",
    );
    expect(result.execution).not.toContain("secret-unbrokered");
  });
});
