import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { git, makeRepo, type Sandbox } from "./helpers.js";

/** PreToolUse hook for agents supporting JSON command hooks (e.g. Claude Code). */
const PRE_TOOL_HOOK = fileURLToPath(
  new URL("../../../.claude/hooks/branch-safety.sh", import.meta.url),
);
/** Universal Git hooks directory enforced for every agent, IDE, and terminal. */
const GITHOOKS_DIR = fileURLToPath(new URL("../../../.githooks", import.meta.url));

let repo: Sandbox;
let wt: string;

beforeAll(() => {
  repo = makeRepo();
  wt = join(repo.main, ".worktrees/feat-wt");
  git(repo.main, "worktree", "add", "-q", "--no-track", "-b", "feat/wt", wt, "origin/main");
});
afterAll(() => repo.cleanup());

function decide(command: string, cwd: string): "deny" | "allow" {
  const r = spawnSync("bash", [PRE_TOOL_HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd }),
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(0);
  if (r.stdout.trim() === "") return "allow";
  const out = JSON.parse(r.stdout) as {
    hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
  };
  expect(out.hookSpecificOutput.permissionDecisionReason).not.toBe("");
  return out.hookSpecificOutput.permissionDecision === "deny" ? "deny" : "allow";
}

describe("PreToolUse branch-safety hook: pushing main", () => {
  it.each([
    "git push origin main",
    'git push origin "main"',
    "git push origin 'main'",
    "git push origin HEAD:main",
    "git push origin HEAD:refs/heads/main",
    "git push origin refs/heads/main",
    "git push -f origin feat/wt:main",
    "git push origin +main",
    "git push --force-with-lease origin main",
    "pnpm lint && git push origin main",
    "git status; git push origin main",
  ])("denies pushing to main even from a worktree: %s", (command) => {
    expect(decide(command, wt)).toBe("deny");
    expect(decide(command, repo.main)).toBe("deny");
  });

  it.each(["git push", "git push origin", "git push origin HEAD", "git push -u origin HEAD"])(
    "denies on main and allows on a task branch: %s",
    (command) => {
      expect(decide(command, repo.main)).toBe("deny");
      expect(decide(command, wt)).toBe("allow");
      expect(decide(`cd ${wt} && ${command}`, repo.main)).toBe("allow");
      expect(decide(`git -C ${wt} ${command.slice(4)}`, repo.main)).toBe("allow");
      expect(decide(`cd ${repo.main} && ${command}`, wt)).toBe("deny");
    },
  );

  it.each([
    "git push -u origin feat/wt",
    "git push origin feat/maintenance",
    "git push origin feat/main-page",
    'git commit -m "do not git push origin main"',
    "git log origin/main..HEAD",
    "git fetch origin main",
  ])("allows safe command: %s", (command) => {
    expect(decide(command, wt)).toBe("allow");
  });
});

describe("PreToolUse branch-safety hook: switching main checkout to task branches", () => {
  it.each([
    "git checkout feat/x",
    "git switch fix/y",
    "git switch -c docs/z",
    "git checkout -b chore/a",
    "git checkout --no-track -b test/b origin/main",
    "git switch -crefactor/c",
    "git switch -C feat/x origin/main",
    'git checkout "feat/x"',
    "git fetch && git checkout feat/x",
  ])("denies in main checkout and allows in worktree: %s", (command) => {
    expect(decide(command, repo.main)).toBe("deny");
    expect(decide(command, wt)).toBe("allow");
  });

  it("tracks target directory across cd and git -C", () => {
    expect(decide(`cd ${wt} && git switch -c feat/y`, repo.main)).toBe("allow");
    expect(decide("cd .worktrees/feat-wt && git switch feat/y", repo.main)).toBe("allow");
    expect(decide(`git -C ${wt} checkout fix/y`, repo.main)).toBe("allow");
    expect(decide(`git -C ${repo.main} switch feat/y`, wt)).toBe("deny");
    expect(decide(`cd ${repo.main} && git checkout feat/y`, wt)).toBe("deny");
  });

  it.each([
    "git status",
    "ls -la",
    "pnpm test",
    "git checkout main",
    "git switch main",
    "git checkout -- feat/file.ts",
    "git switch -c spike/foo",
    "git branch feat/x",
    "git worktree add .worktrees/feat-x -b feat/x",
    "git restore feat/file.ts",
  ])("allows in main checkout: %s", (command) => {
    expect(decide(command, repo.main)).toBe("allow");
  });

  it("capybara.allowMainCheckoutTaskBranch allows branch switch only, never pushing main", () => {
    git(repo.main, "config", "capybara.allowMainCheckoutTaskBranch", "true");
    try {
      expect(decide("git checkout feat/x", repo.main)).toBe("allow");
      expect(decide("git push origin main", repo.main)).toBe("deny");
    } finally {
      git(repo.main, "config", "--unset", "capybara.allowMainCheckoutTaskBranch");
    }
  });
});

describe("Universal .githooks (all agents and terminals)", () => {
  let sb: Sandbox;
  let taskWt: string;

  function runGit(cwd: string, ...args: string[]) {
    return spawnSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    );
  }

  beforeAll(() => {
    sb = makeRepo();
    cpSync(GITHOOKS_DIR, join(sb.main, ".githooks"), { recursive: true });
    const ciInstall = spawnSync(process.execPath, [join(sb.main, ".githooks/install.mjs")], {
      cwd: sb.main,
      encoding: "utf8",
      env: { ...process.env, CI: "true" },
    });
    expect(ciInstall.status, ciInstall.stderr).toBe(0);
    expect(() => git(sb.main, "config", "--local", "--get", "core.hooksPath")).toThrow();

    const install = spawnSync(process.execPath, [join(sb.main, ".githooks/install.mjs")], {
      cwd: sb.main,
      encoding: "utf8",
      env: { ...process.env, CI: "" },
    });
    expect(install.status, install.stderr).toBe(0);
    taskWt = join(sb.main, ".worktrees/feat-ok");
    git(sb.main, "worktree", "add", "-q", "--no-track", "-b", "feat/ok", taskWt, "origin/main");
    cpSync(GITHOOKS_DIR, join(taskWt, ".githooks"), { recursive: true });
  });

  afterAll(() => sb.cleanup());

  it("installs core.hooksPath and blocks direct commits on main", () => {
    expect(git(sb.main, "config", "--local", "--get", "core.hooksPath")).toBe(".githooks");
    writeFileSync(join(sb.main, "direct.txt"), "nope\n");
    git(sb.main, "add", "direct.txt");
    const commitMain = runGit(sb.main, "commit", "-m", "chore: direct main commit");
    expect(commitMain.status).not.toBe(0);
    expect(commitMain.stderr).toContain("Direct commits on 'main' are blocked");
    git(sb.main, "reset", "--hard", "-q");
  });

  it("blocks switching the main checkout to a task branch and restores HEAD to main", () => {
    const switchMain = runGit(sb.main, "switch", "-c", "feat/blocked-in-main");
    expect(switchMain.status).not.toBe(0);
    expect(switchMain.stderr).toContain("HEAD restored to 'main'");
    expect(git(sb.main, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

    expect(runGit(sb.main, "switch", "-c", "spike/tmp").status).toBe(0);
    writeFileSync(join(sb.main, "spike.txt"), "spike\n");
    git(sb.main, "add", "spike.txt");
    expect(runGit(sb.main, "commit", "-m", "chore: spike").status).toBe(0);
    const fromSpike = runGit(sb.main, "switch", "-c", "feat/from-spike");
    expect(fromSpike.status).not.toBe(0);
    expect(git(sb.main, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(sb.main, "status", "--porcelain", "-uno")).toBe("");
    expect(existsSync(join(sb.main, "spike.txt"))).toBe(false);

    mkdirSync(join(sb.main, "feat"), { recursive: true });
    expect(runGit(sb.main, "checkout", "--", ".gitignore").status).toBe(0);
  });

  it("allows worktree switches, commits, and task pushes while blocking pushes to main", () => {
    expect(runGit(taskWt, "switch", "-c", "fix/ok-2").status).toBe(0);
    writeFileSync(join(taskWt, "feature.txt"), "ok\n");
    git(taskWt, "add", "feature.txt");
    const commitWt = runGit(taskWt, "commit", "-m", "fix: worktree commit");
    expect(commitWt.status, commitWt.stderr).toBe(0);

    const pushTask = runGit(taskWt, "push", "-u", "origin", "fix/ok-2");
    expect(pushTask.status, pushTask.stderr).toBe(0);

    const pushMainFromWt = runGit(taskWt, "push", "origin", "HEAD:main");
    expect(pushMainFromWt.status).not.toBe(0);
    expect(pushMainFromWt.stderr).toContain("Direct pushes to 'main' are blocked");
  });
});
