import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { admittedDirectory } from "../../daemon/workspace.js";

let home: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "agent-home-")));
  mkdirSync(join(home, "project", "src"), { recursive: true });
  mkdirSync(join(home, "project2"));
  symlinkSync(join(home, "project"), join(home, "link"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const check = (root: string, cwd: string, requested: string | null = cwd) =>
  admittedDirectory({ root, cwd, deviceId: "device" }, requested, home, true);

it("compares canonical directory components after expanding home", () => {
  expect(check("~/project", "~/project/src", join(home, "project", "src"))).toBe(
    join(home, "project", "src"),
  );
  for (const path of [
    "~/project2",
    "~/link",
    "~/project/../project",
    "~/project/./src",
    "~/project//src",
    "project",
  ])
    expect(() => check("~/project", path)).toThrow();
  expect(() => check("~/project", "~/project/src", "~/project")).toThrow();
  expect(() => check("~/link", "~/link/src")).toThrow();
});

it("creates only the assigned private free workspace", () => {
  const path = "~/.capybara/workspace/device";
  expect(() => check("~", path, null)).toThrow();
  expect(() => check(`${path}2`, `${path}2`, null)).toThrow();
  expect(statSync(check(path, path, null)).mode & 0o777).toBe(0o700);
  expect(check(path, path, null)).toBe(join(home, path.slice(2)));
});

it("never creates a directory through a linked free workspace ancestor", () => {
  symlinkSync(join(home, "project"), join(home, ".capybara"));
  const path = "~/.capybara/workspace/device";
  expect(() => check(path, path, null)).toThrow();
  expect(() => statSync(join(home, "project", "workspace"))).toThrow();
});
