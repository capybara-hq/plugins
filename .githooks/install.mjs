import { spawnSync } from "node:child_process";
import { chmodSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const hooksDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(hooksDir);
const force = process.argv.includes("--force");
const isCi = Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");

if (!isCi || force) {
  for (const hook of ["pre-commit", "pre-push", "post-checkout"]) {
    const file = join(hooksDir, hook);
    if (existsSync(file)) {
      try {
        chmodSync(file, 0o755);
      } catch {
        // Ignore read-only filesystems (e.g. container image builds).
      }
    }
  }

  const probe = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

  if (probe.status === 0) {
    const current = spawnSync("git", ["config", "--local", "--get", "core.hooksPath"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const value = (current.stdout ?? "").trim();
    if (value === "" || (force && value !== ".githooks")) {
      spawnSync("git", ["config", "--local", "core.hooksPath", ".githooks"], {
        cwd: repoRoot,
        stdio: "ignore",
      });
    }
  }
}
