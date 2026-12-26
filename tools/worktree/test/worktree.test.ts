import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  cmdNew,
  cmdPrune,
  cmdRm,
  dirNameForBranch,
  parseNewArgs,
  parsePruneArgs,
  parseRmArgs,
  WORKTREE_DIR,
} from "../src/worktree.js";
import { git, makeRepo, type Sandbox } from "./helpers.js";

describe("parseNewArgs", () => {
  const remotes = ["origin"];
  const defaultFrom = "origin/main";

  it("defaults to origin/main and installs dependencies", () => {
    expect(parseNewArgs(["feat/x"], remotes, defaultFrom)).toEqual({
      branch: "feat/x",
      from: "origin/main",
      install: true,
    });
  });

  it("accepts --from, --from=, and --no-install", () => {
    expect(
      parseNewArgs(["fix/y", "--from", "origin/feat/x", "--no-install"], remotes, defaultFrom),
    ).toEqual({
      branch: "fix/y",
      from: "origin/feat/x",
      install: false,
    });
    expect(parseNewArgs(["fix/y", "--from=feat/x"], remotes, defaultFrom).from).toBe("feat/x");
  });

  it("requires the branch name first and rejects reversed options", () => {
    expect(() => parseNewArgs(["--from", "origin/main", "feat/x"], remotes, defaultFrom)).toThrow(
      /first argument must be the branch name/,
    );
    expect(() => parseNewArgs([], remotes, defaultFrom)).toThrow(/Missing branch name/);
  });

  it("rejects branch names starting with a remote name", () => {
    expect(() => parseNewArgs(["origin/main"], remotes, defaultFrom)).toThrow(/remote name/);
    expect(() => parseNewArgs(["origin"], remotes, defaultFrom)).toThrow(/remote name/);
    expect(parseNewArgs(["originals/x"], remotes, defaultFrom).branch).toBe("originals/x");
  });

  it("rejects extra positionals, missing --from values, and unknown options", () => {
    expect(() => parseNewArgs(["feat/x", "feat/y"], remotes, defaultFrom)).toThrow(
      /Expected one branch name/,
    );
    expect(() => parseNewArgs(["feat/x", "--from"], remotes, defaultFrom)).toThrow(
      /Missing value after --from/,
    );
    expect(() => parseNewArgs(["feat/x", "--from", "--no-install"], remotes, defaultFrom)).toThrow(
      /Missing value after --from/,
    );
    expect(() => parseNewArgs(["feat/x", "--from="], remotes, defaultFrom)).toThrow(
      /Missing value after --from=/,
    );
    expect(() => parseNewArgs(["feat/x", "--form", "origin/feat/y"], remotes, defaultFrom)).toThrow(
      /Unknown option/,
    );
  });
});

describe("parseRmArgs / parsePruneArgs / dirNameForBranch", () => {
  it("rm accepts one name and optional --force", () => {
    expect(parseRmArgs(["feat/x"])).toEqual({ name: "feat/x", force: false });
    expect(parseRmArgs(["feat-x", "--force"])).toEqual({ name: "feat-x", force: true });
    expect(() => parseRmArgs([])).toThrow(/Usage/);
    expect(() => parseRmArgs(["a", "b"])).toThrow(/Usage/);
    expect(() => parseRmArgs(["a", "-f"])).toThrow(/Unknown option/);
  });

  it("prune accepts --dry-run and --no-fetch only", () => {
    expect(parsePruneArgs([])).toEqual({ dryRun: false, fetch: true });
    expect(parsePruneArgs(["--dry-run", "--no-fetch"])).toEqual({ dryRun: true, fetch: false });
    expect(() => parsePruneArgs(["--unknown"])).toThrow(/Unknown option/);
    expect(() => parsePruneArgs(["extra"])).toThrow(/Unexpected argument/);
  });

  it("replaces slashes with hyphens in directory names", () => {
    expect(dirNameForBranch("feat/m7-release")).toBe("feat-m7-release");
    expect(dirNameForBranch("chore/a/b")).toBe("chore-a-b");
  });
});

describe("wt:new / wt:rm", () => {
  let repo: Sandbox | undefined;
  const log = () => {};
  afterEach(() => {
    repo?.cleanup();
    repo = undefined;
  });

  it("creates a new untracked branch from --from when absent on origin", () => {
    repo = makeRepo();
    const target = cmdNew(["feat/new", "--no-install"], { cwd: repo.main, log });
    expect(target).toBe(join(repo.main, WORKTREE_DIR, "feat-new"));
    expect(git(target, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/new");
    expect(git(target, "rev-parse", "HEAD")).toBe(git(repo.main, "rev-parse", "origin/main"));
    expect(() => git(target, "rev-parse", "--abbrev-ref", "feat/new@{upstream}")).toThrow();
    expect(git(repo.main, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  });

  it("in a fork clone, new branches start from upstream/main", () => {
    repo = makeRepo();
    const url = "https://github.com/capybara-hq/plugins.git";
    const upstream = join(repo.base, "upstream.git");
    const work = join(repo.base, "work");
    git(repo.base, "clone", "-q", "--bare", repo.origin, upstream);
    git(repo.base, "clone", "-q", upstream, work);
    writeFileSync(join(work, "ahead.txt"), "ahead\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "upstream ahead");
    git(work, "push", "-q", "origin", "main");
    git(repo.main, "config", `url.${upstream}.insteadOf`, url);
    git(repo.main, "remote", "add", "upstream", url);
    const target = cmdNew(["feat/fork", "--no-install"], { cwd: repo.main, log });
    expect(git(target, "rev-parse", "HEAD")).toBe(git(upstream, "rev-parse", "main"));
    expect(git(repo.main, "rev-parse", "origin/main")).not.toBe(git(upstream, "rev-parse", "main"));
  });

  it("checks out and tracks an existing remote branch", () => {
    repo = makeRepo();
    const target = cmdNew(["feat/remote", "--no-install"], { cwd: repo.main, log });
    expect(existsSync(join(target, "remote.txt"))).toBe(true);
    expect(git(target, "rev-parse", "--abbrev-ref", "feat/remote@{upstream}")).toBe(
      "origin/feat/remote",
    );
  });

  it("places new worktrees under the main checkout even when run from another worktree", () => {
    repo = makeRepo();
    const first = cmdNew(["feat/a", "--no-install"], { cwd: repo.main, log });
    const second = cmdNew(["fix/b", "--no-install", "--from", "feat/a"], { cwd: first, log });
    expect(second).toBe(join(repo.main, WORKTREE_DIR, "fix-b"));
  });

  it("refuses when .worktrees/ is not ignored by .gitignore", () => {
    repo = makeRepo({ ignoreWorktrees: false });
    const cwd = repo.main;
    expect(() => cmdNew(["feat/x", "--no-install"], { cwd, log })).toThrow(/gitignore/);
    expect(existsSync(join(repo.main, WORKTREE_DIR))).toBe(false);
  });

  it("removes worktrees by branch or directory name, including legacy .claude/worktrees", () => {
    repo = makeRepo();
    const cwd = repo.main;
    const target = cmdNew(["feat/x", "--no-install"], { cwd, log });
    expect(() => cmdNew(["feat/x", "--no-install"], { cwd, log })).toThrow(/already exists/);
    expect(cmdRm(["feat/x"], { cwd, log })).toBe(target);
    expect(existsSync(target)).toBe(false);
    expect(git(repo.main, "branch", "--list", "feat/x")).toContain("feat/x");

    const legacyDir = join(repo.main, ".claude/worktrees/feat-legacy");
    mkdirSync(join(repo.main, ".claude/worktrees"), { recursive: true });
    git(repo.main, "worktree", "add", "-q", "--no-track", "-b", "feat/legacy", legacyDir);
    expect(cmdRm(["feat/legacy"], { cwd, log })).toBe(legacyDir);
    expect(existsSync(legacyDir)).toBe(false);
    expect(() => cmdRm(["feat/none"], { cwd, log })).toThrow(/not found/);
    expect(() => cmdRm([".."], { cwd, log })).toThrow(/not found/);
    expect(() => cmdRm(["."], { cwd, log })).toThrow(/not found/);
  });
});

describe("wt:prune", () => {
  let repo: Sandbox;
  let ancestorWt: string;
  let squashWt: string;
  let legacyWt: string;
  let dirtyWt: string;
  let unmergedWt: string;
  let lockedWt: string;
  const log = () => {};

  beforeAll(() => {
    repo = makeRepo();
    mkdirSync(join(repo.main, WORKTREE_DIR), { recursive: true });
    mkdirSync(join(repo.main, ".claude/worktrees"), { recursive: true });

    const addWt = (dir: string, branch: string) => {
      git(repo.main, "worktree", "add", "-q", "--no-track", "-b", branch, dir, "origin/main");
      return dir;
    };

    ancestorWt = addWt(join(repo.main, WORKTREE_DIR, "feat-ancestor"), "feat/ancestor");
    squashWt = addWt(join(repo.main, WORKTREE_DIR, "feat-squashed"), "feat/squashed");
    writeFileSync(join(squashWt, "squashed.txt"), "landed via squash\n");
    git(squashWt, "add", ".");
    git(squashWt, "commit", "-q", "-m", "feat: add squashed file");

    writeFileSync(join(repo.main, "squashed.txt"), "landed via squash\n");
    git(repo.main, "add", ".");
    git(repo.main, "commit", "-q", "-m", "feat: add squashed file (#1)");
    git(repo.main, "push", "-q", "origin", "main");

    legacyWt = addWt(join(repo.main, ".claude/worktrees/feat-old-claude"), "feat/old-claude");

    dirtyWt = addWt(join(repo.main, WORKTREE_DIR, "feat-dirty"), "feat/dirty");
    writeFileSync(join(dirtyWt, "uncommitted.txt"), "wip\n");

    unmergedWt = addWt(join(repo.main, WORKTREE_DIR, "feat-unmerged"), "feat/unmerged");
    writeFileSync(join(unmergedWt, "unmerged.txt"), "new work\n");
    git(unmergedWt, "add", ".");
    git(unmergedWt, "commit", "-q", "-m", "feat: unmerged work");

    lockedWt = addWt(join(repo.main, WORKTREE_DIR, "feat-locked"), "feat/locked");
    git(repo.main, "worktree", "lock", lockedWt);
  });

  afterAll(() => repo.cleanup());

  it("reports prunable and skipped worktrees without removing anything under --dry-run", () => {
    const dry = cmdPrune(["--dry-run", "--no-fetch"], { cwd: repo.main, log, backgroundRm: false });
    expect(dry.dryRun).toBe(true);
    expect(dry.pruned.map((p) => p.branch).sort()).toEqual([
      "feat/ancestor",
      "feat/old-claude",
      "feat/squashed",
    ]);
    expect(existsSync(ancestorWt)).toBe(true);

    const fromInside = cmdPrune(["--dry-run", "--no-fetch"], {
      cwd: ancestorWt,
      log,
      backgroundRm: false,
    });
    expect(fromInside.pruned.map((p) => p.branch)).not.toContain("feat/ancestor");
    expect(fromInside.skipped).toContainEqual({
      path: ancestorWt,
      branch: "feat/ancestor",
      reason: "current",
    });
  });

  it("prunes clean ancestor-merged and squash-merged worktrees while keeping dirty, unmerged, and locked ones", () => {
    const res = cmdPrune(["--no-fetch"], { cwd: repo.main, log, backgroundRm: false });
    expect(res.dryRun).toBe(false);
    expect(res.pruned.map((p) => p.branch).sort()).toEqual([
      "feat/ancestor",
      "feat/old-claude",
      "feat/squashed",
    ]);
    expect(res.skipped).toEqual(
      expect.arrayContaining([
        { path: dirtyWt, branch: "feat/dirty", reason: "dirty" },
        { path: unmergedWt, branch: "feat/unmerged", reason: "unmerged" },
        { path: lockedWt, branch: "feat/locked", reason: "locked" },
      ]),
    );
    expect(existsSync(ancestorWt)).toBe(false);
    expect(existsSync(squashWt)).toBe(false);
    expect(existsSync(legacyWt)).toBe(false);
    expect(existsSync(dirtyWt)).toBe(true);
    expect(existsSync(unmergedWt)).toBe(true);
    expect(existsSync(lockedWt)).toBe(true);
  });
});
