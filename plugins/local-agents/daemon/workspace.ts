import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function expand(value: string, home: string): string {
  let path = value;
  if (value === "~") path = home;
  else if (value.startsWith("~/")) path = home + value.slice(1);
  if (!isAbsolute(path) || resolve(path) !== path)
    throw Error("Expected a canonical absolute directory.");
  return path;
}

function directory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path)
    throw Error("The working directory must be a directory without links.");
}

/** Check each existing parent before creating one more component. Never use recursive mkdir here. */
export function admittedDirectory(
  binding: { root: string; cwd: string; deviceId: string },
  requested: string | null,
  home: string,
  create = false,
): string {
  const root = expand(binding.root, home);
  const cwd = expand(binding.cwd, home);
  if (requested === null) {
    if (
      !/^[A-Za-z0-9_-]{1,128}$/.test(binding.deviceId) ||
      root !== cwd ||
      cwd !== join(home, ".capybara", "workspace", binding.deviceId)
    )
      throw Error("Wrong free workspace.");
    directory(home);
    let parent = home;
    for (const part of [".capybara", "workspace", binding.deviceId]) {
      parent = join(parent, part);
      if (create) {
        try {
          mkdirSync(parent, { mode: 0o700 });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
      }
      directory(parent);
    }
  } else if (expand(requested, home) !== cwd)
    throw Error("Working directory does not match admission.");
  directory(root);
  directory(cwd);
  const rel = relative(root, cwd);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw Error("Working directory is outside the selected root.");
  return cwd;
}

/** Recheck previously admitted canonical paths for a display hint only. Never create a directory. */
export async function stillAdmittedDirectory(
  binding: { root: string; cwd: string },
  home: string,
  launchCwd: string,
  allowed: () => boolean = () => true,
): Promise<boolean> {
  if (expand(binding.cwd, home) !== launchCwd) return false;
  for (const path of new Set([expand(binding.root, home), launchCwd])) {
    if (
      !allowed() ||
      !(await lstat(path)).isDirectory() ||
      !allowed() ||
      (await realpath(path)) !== path
    )
      return false;
  }
  return true;
}
