import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { JPushDeployment } from "../src/config.js";

/** stdout and stderr of `capybara-plugin` from the workspace root (check prints on stderr). */
const cliAll = (...args: string[]) => {
  const r = spawnSync("pnpm", ["exec", "capybara-plugin", ...args], { encoding: "utf8" });
  return `${r.stdout}${r.stderr}`;
};

const base = { appKey: "k", masterSecret: "s", applicationIds: ["com.example.app"] };

describe("push-jpush deployment config", () => {
  it("stays inside the isolated runtime's config schema subset", () => {
    const report = cliAll("check", "--plugins", "plugins/push-jpush");
    const execution = report.split("\n").find((l) => / perm-execution /.test(l));
    expect(execution).toBeDefined();
    expect(execution).not.toContain("execution.config.unsupported");
  }, 60_000);

  it("still refuses what it refused before", () => {
    const ok = (v: unknown) => JPushDeployment.safeParse(v).success;
    expect(ok(base)).toBe(true);
    expect(ok({ ...base, applicationIds: ["-bad"] })).toBe(false);
    expect(ok({ ...base, applicationIds: ["com/example"] })).toBe(false);
    expect(ok({ ...base, applicationIds: ["com.example_app-2"] })).toBe(true);
    for (const level of [1, 2, 16]) {
      expect(ok({ ...base, oppo: { category: "IM", notifyLevel: level } })).toBe(true);
    }
    for (const level of [0, 3, 4, 8, 17, 1.5]) {
      expect(ok({ ...base, oppo: { category: "IM", notifyLevel: level } })).toBe(false);
    }
    expect(ok({ ...base, oppo: { notifyLevel: 2 } })).toBe(false);
  });
});
