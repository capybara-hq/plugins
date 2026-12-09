import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { GoogleDeployment, loginConfig } from "../src/config.js";

/** stdout and stderr of `capybara-plugin` from the workspace root (check prints on stderr). */
const cliAll = (...args: string[]) => {
  const r = spawnSync("pnpm", ["exec", "capybara-plugin", ...args], { encoding: "utf8" });
  return `${r.stdout}${r.stderr}`;
};

describe("google deployment config", () => {
  it("stays inside the isolated runtime's config schema subset", () => {
    const report = cliAll("check", "--plugins", "plugins/google");
    const execution = report.split("\n").find((l) => / perm-execution /.test(l));
    expect(execution).toBeDefined();
    expect(execution).not.toContain("execution.config.unsupported");
  }, 60_000);

  it("still accepts, normalizes and refuses the same allowed domains", () => {
    const ok = (allowedDomains: unknown) =>
      GoogleDeployment.safeParse({ clientId: "c", clientSecret: "s", allowedDomains }).success;
    expect(ok(["example.com", "a.example.co.uk"])).toBe(true);
    expect(ok(["not a domain"])).toBe(false);
    expect(ok(["gmail.com"])).toBe(false);
    expect(ok(["-bad.example"])).toBe(false);
    expect(
      loginConfig({
        clientId: "c",
        clientSecret: "s",
        allowedDomains: [" Example.COM ", "example.com", "b.example"],
      }).allowedDomains,
    ).toEqual(["example.com", "b.example"]);
  });
});
