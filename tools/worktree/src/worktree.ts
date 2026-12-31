import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { findUpstream, readRemotes } from "@capybara-hq/dev/remotes";

/**
 * Git worktree helper (`pnpm wt:new | wt:rm | wt:ls | wt:prune`).
 *
 * Convention (see AGENTS.md, "Branches and worktrees"): the main checkout stays on `main`, and
 * every task works in an isolated worktree under `.worktrees/<dir>` (gitignored). Legacy worktrees
 * under `.claude/worktrees/<dir>` remain supported by `wt:rm` and `wt:prune`.
 *
 * Branch safety is enforced for all agents and terminals by `.githooks/` (`core.hooksPath`,
 * installed automatically by `prepare` / `node .githooks/install.mjs`) and pre-checked before
 * command execution by `.claude/hooks/branch-safety.sh` where supported.
 */

export const WORKTREE_DIR = ".worktrees";
export const LEGACY_WORKTREE_DIRS = [".claude/worktrees"] as const;
export const WORKTREE_WARN_THRESHOLD = 30;

/** This repository's name under github.com/capybara-hq, used to find the upstream remote. */
const REPO = "plugins";

export interface RunOptions {
  /** Working directory (main checkout or any worktree); defaults to `process.cwd()`. */
  cwd?: string;
  /** Output sink (collected in tests); defaults to `console.log`. */
  log?: (line: string) => void;
  /** Detach `rm -rf` in the background for `node_modules`-bearing worktrees; default `true`. */
  backgroundRm?: boolean;
  /** Warn on `wt:new` when managed worktrees exceed this count; default `WORKTREE_WARN_THRESHOLD`. */
  warnThreshold?: number;
  /** Injectable merged-PR lookup for `wt:prune --merged-prs` (branch -> merged head SHAs). */
  mergedPrLookup?: (root: string) => ReadonlyMap<string, ReadonlySet<string>>;
}

export interface PrunedItem {
  path: string;
  branch: string;
  head: string;
}

export interface SkippedItem {
  path: string;
  branch: string;
  reason: "locked" | "dirty" | "unmerged" | "current";
}

export interface PruneResult {
  base: string;
  dryRun: boolean;
  pruned: PrunedItem[];
  skipped: SkippedItem[];
  deletedBranches?: string[];
}

function git(args: string[], cwd: string, maxBuffer = 16 * 1024 * 1024): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Root directory of the main checkout (always the first entry of `git worktree list`). */
export function mainRoot(cwd: string): string {
  const first = git(["worktree", "list", "--porcelain"], cwd).split("\n")[0] ?? "";
  const root = first.replace(/^worktree /, "");
  if (!root) throw new Error("Could not locate main worktree (`git worktree list` returned empty)");
  return root;
}

/** Branch name -> directory name (`feat/m7-release` -> `feat-m7-release`). */
export function dirNameForBranch(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]/g, "-");
}

function ensureIgnored(root: string): void {
  // Probe a child path because trailing-slash rules (`.worktrees/`) match directories only once created.
  const r = spawnSync("git", ["check-ignore", "-q", `${WORKTREE_DIR}/probe`], { cwd: root });
  if (r.status !== 0) {
    throw new Error(
      `${WORKTREE_DIR}/ is not ignored by .gitignore; add it before creating worktrees inside the checkout`,
    );
  }
}

const NEW_USAGE = [
  "Usage: pnpm wt:new <branch> [--from <ref>] [--no-install]",
  "       The branch name must be the first argument; options come after it.",
  "  Examples: pnpm wt:new feat/m7-release",
  "            pnpm wt:new fix/foo --from origin/feat/m7-release",
].join("\n");

function remoteNames(root: string): string[] {
  try {
    const out = git(["remote"], root)
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
    return out.length > 0 ? out : ["origin"];
  } catch {
    return ["origin"];
  }
}

/**
 * Strict argument parser for `wt:new`.
 *
 * Rejects reversed arguments (`--from origin/main feat/x`) up front so `origin/main` is never
 * mistaken for a local branch name (which would create an ambiguous `refs/heads/origin/main` ref).
 */
export function parseNewArgs(
  argv: string[],
  remotes: string[],
  defaultFrom: string,
): { branch: string; from: string; install: boolean } {
  const first = argv[0];
  if (first === undefined) throw new Error(`Missing branch name.\n${NEW_USAGE}`);
  if (first.startsWith("-")) {
    throw new Error(
      `The first argument must be the branch name, got option \`${first}\`.\n` +
        "Putting `--from <ref>` before the branch risks creating a literal local branch named `origin/main`.\n" +
        NEW_USAGE,
    );
  }

  const positionals: string[] = [];
  let from = defaultFrom;
  let install = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--from") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("-")) {
        throw new Error(
          `Missing value after --from (got ${v === undefined ? "end of arguments" : `option \`${v}\``}).\n${NEW_USAGE}`,
        );
      }
      from = v;
      i++;
      continue;
    }
    if (a.startsWith("--from=")) {
      const v = a.slice("--from=".length);
      if (!v) throw new Error(`Missing value after --from=.\n${NEW_USAGE}`);
      from = v;
      continue;
    }
    if (a === "--no-install") {
      install = false;
      continue;
    }
    if (a.startsWith("-")) {
      throw new Error(`Unknown option \`${a}\`.\n${NEW_USAGE}`);
    }
    positionals.push(a);
  }

  if (positionals.length > 1) {
    throw new Error(
      `Expected one branch name, got ${positionals.length}: ${positionals.map((x) => `\`${x}\``).join(" ")}.\n${NEW_USAGE}`,
    );
  }

  const branch = positionals[0] as string;
  const hitRemote = remotes.find((r) => branch === r || branch.startsWith(`${r}/`));
  if (hitRemote) {
    throw new Error(
      `Branch name \`${branch}\` starts with remote name \`${hitRemote}\` (likely a start ref placed in the branch position).\n${NEW_USAGE}`,
    );
  }
  return { branch, from, install };
}

/** Argument parser for `wt:rm`: one worktree (branch or directory name) plus optional `--force`. */
export function parseRmArgs(argv: string[]): { name: string; force: boolean } {
  const usage = "Usage: pnpm wt:rm <branch|dir> [--force]";
  const positionals: string[] = [];
  let force = false;
  for (const a of argv) {
    if (a === "--force") force = true;
    else if (a.startsWith("-")) throw new Error(`Unknown option \`${a}\`.\n${usage}`);
    else positionals.push(a);
  }
  if (positionals.length !== 1) throw new Error(usage);
  return { name: positionals[0] as string, force };
}

/** Argument parser for `wt:prune`: optional `--dry-run`, `--no-fetch`, `--merged-prs`, `--delete-branches`. */
export function parsePruneArgs(argv: string[]): {
  dryRun: boolean;
  fetch: boolean;
  mergedPrs: boolean;
  deleteBranches: boolean;
} {
  const usage = "Usage: pnpm wt:prune [--dry-run] [--no-fetch] [--merged-prs] [--delete-branches]";
  let dryRun = false;
  let fetch = true;
  let mergedPrs = false;
  let deleteBranches = false;
  for (const a of argv) {
    if (a === "--dry-run") dryRun = true;
    else if (a === "--no-fetch") fetch = false;
    else if (a === "--merged-prs") mergedPrs = true;
    else if (a === "--delete-branches") deleteBranches = true;
    else if (a.startsWith("-")) throw new Error(`Unknown option \`${a}\`.\n${usage}`);
    else throw new Error(`Unexpected argument \`${a}\`.\n${usage}`);
  }
  return { dryRun, fetch, mergedPrs, deleteBranches };
}

interface WorktreeEntry {
  path: string;
  head: string;
  branch: string | null;
  locked: boolean;
}

function listWorktrees(root: string): WorktreeEntry[] {
  const raw = git(["worktree", "list", "--porcelain"], root);
  if (!raw) return [];
  return raw
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      let path = "";
      let head = "";
      let branch: string | null = null;
      let locked = false;
      for (const line of block.split("\n")) {
        if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
        else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length);
        else if (line.startsWith("branch ")) branch = line.slice("branch ".length);
        else if (line === "locked" || line.startsWith("locked ")) locked = true;
      }
      return { path, head, branch, locked };
    });
}

function managedDirs(root: string): string[] {
  return [WORKTREE_DIR, ...LEGACY_WORKTREE_DIRS].map((d) => resolve(root, d));
}

function isManagedPath(wtPath: string, dirs: string[]): boolean {
  return dirs.some((dir) => wtPath.startsWith(`${dir}/`));
}

function refExists(root: string, ref: string): boolean {
  return spawnSync("git", ["show-ref", "--verify", "--quiet", ref], { cwd: root }).status === 0;
}

export function cmdNew(argv: string[], opts: RunOptions = {}): string {
  const log = opts.log ?? console.log;
  const root = mainRoot(opts.cwd ?? process.cwd());
  const upstream = findUpstream(readRemotes(root), REPO);
  const upstreamRemote = upstream?.remote ?? "origin";
  const { branch, from, install } = parseNewArgs(argv, remoteNames(root), `${upstreamRemote}/main`);
  if (spawnSync("git", ["check-ref-format", "--branch", branch], { cwd: root }).status !== 0) {
    throw new Error(`\`${branch}\` is not a valid git branch name`);
  }
  ensureIgnored(root);
  const dirName = dirNameForBranch(branch);
  for (const baseDir of managedDirs(root)) {
    const existing = resolve(baseDir, dirName);
    if (existsSync(existing)) {
      throw new Error(`Worktree directory already exists: ${existing} (run pnpm wt:rm first)`);
    }
  }
  const target = resolve(root, WORKTREE_DIR, dirName);

  // Fetch upstream (default start point) and, in a fork clone, origin too (existing branches).
  for (const remote of new Set([upstreamRemote, "origin"])) {
    execFileSync("git", ["fetch", remote], { cwd: root, stdio: "inherit" });
  }
  let mode: string;
  if (refExists(root, `refs/heads/${branch}`)) {
    execFileSync("git", ["worktree", "add", target, branch], { cwd: root, stdio: "inherit" });
    mode = "checked out existing local branch";
  } else if (refExists(root, `refs/remotes/origin/${branch}`)) {
    execFileSync("git", ["worktree", "add", "--track", "-b", branch, target, `origin/${branch}`], {
      cwd: root,
      stdio: "inherit",
    });
    mode = "checked out remote branch";
  } else {
    // --no-track prevents a bare `git push` from targeting upstream/origin main.
    execFileSync("git", ["worktree", "add", "--no-track", "-b", branch, target, from], {
      cwd: root,
      stdio: "inherit",
    });
    mode = upstream?.fork
      ? `Created from ${from}, not pushed yet; origin is your fork, push with git push -u origin ${branch}`
      : `Created from ${from}, not pushed yet; first push: git push -u origin ${branch}`;
  }

  if (install) {
    execFileSync("pnpm", ["install", "--prefer-offline"], { cwd: target, stdio: "inherit" });
  }
  const dirs = managedDirs(root);
  const managedCount = listWorktrees(root)
    .slice(1)
    .filter((entry) => isManagedPath(entry.path, dirs) && existsSync(entry.path)).length;
  const threshold = opts.warnThreshold ?? WORKTREE_WARN_THRESHOLD;
  const summary: Record<string, unknown> = {
    path: target,
    branch,
    mode,
    installed: install,
    next: `cd ${target}`,
  };
  if (managedCount > threshold) {
    summary.warning = `You have ${managedCount} managed worktrees; run \`pnpm wt:prune --dry-run\` to review merged ones.`;
  }
  log(JSON.stringify(summary, null, 2));
  return target;
}

function resolveManagedWorktree(root: string, name: string): string | null {
  const dirs = managedDirs(root);
  const slug = dirNameForBranch(name);
  for (const dir of dirs) {
    const byExact = resolve(dir, name);
    if (isManagedPath(byExact, dirs) && existsSync(byExact)) return byExact;
    const bySlug = resolve(dir, slug);
    if (isManagedPath(bySlug, dirs) && existsSync(bySlug)) return bySlug;
  }
  for (const entry of listWorktrees(root).slice(1)) {
    if (!isManagedPath(entry.path, dirs)) continue;
    if (entry.branch === `refs/heads/${name}` && existsSync(entry.path)) return entry.path;
  }
  return null;
}

export function cmdRm(argv: string[], opts: RunOptions = {}): string {
  const log = opts.log ?? console.log;
  const { name, force } = parseRmArgs(argv);
  const root = mainRoot(opts.cwd ?? process.cwd());
  const candidate = resolveManagedWorktree(root, name);
  if (!candidate) {
    throw new Error(`Worktree not found under ${WORKTREE_DIR}/: ${name}`);
  }
  const args = ["worktree", "remove", candidate];
  if (force) args.push("--force");
  execFileSync("git", args, { cwd: root, stdio: "inherit" });
  execFileSync("git", ["worktree", "prune"], { cwd: root, stdio: "inherit" });
  log(`Removed ${candidate} (local branch ref kept; delete with git branch -d <branch> if unused)`);
  return candidate;
}

function tryRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function isInsideWorktree(callerCwd: string, entryPath: string, entryReal: string): boolean {
  return (
    callerCwd === entryPath ||
    callerCwd.startsWith(`${entryPath}/`) ||
    callerCwd === entryReal ||
    callerCwd.startsWith(`${entryReal}/`)
  );
}

export function parseMergedPrJson(raw: string): ReadonlyMap<string, ReadonlySet<string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "[]");
  } catch (err) {
    throw new Error(
      `Failed to parse merged PR list from \`gh\` (${(err as Error).message}). ` +
        "Rerun without `--merged-prs`.",
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      "Unexpected response from `gh pr list --json` (expected an array). " +
        "Rerun without `--merged-prs`.",
    );
  }
  const map = new Map<string, Set<string>>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const row = item as { headRefName?: unknown; headRefOid?: unknown };
    if (typeof row.headRefName !== "string" || typeof row.headRefOid !== "string") continue;
    if (!row.headRefName || !row.headRefOid) continue;
    let heads = map.get(row.headRefName);
    if (!heads) {
      heads = new Set<string>();
      map.set(row.headRefName, heads);
    }
    heads.add(row.headRefOid);
  }
  return map;
}

function defaultMergedPrLookup(root: string): ReadonlyMap<string, ReadonlySet<string>> {
  const r = spawnSync(
    "gh",
    ["pr", "list", "--state", "merged", "--limit", "1000", "--json", "headRefName,headRefOid"],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (r.error || r.status !== 0) {
    const detail = r.error?.message || (r.stderr ?? "").trim() || `exit ${r.status ?? "signal"}`;
    throw new Error(
      `Failed to query merged PRs via \`gh\` (${detail}). ` +
        "Install/authenticate `gh` or rerun without `--merged-prs`.",
    );
  }
  return parseMergedPrJson(r.stdout ?? "");
}

function isWorktreeMerged(
  root: string,
  baseRef: string,
  mainTree: string,
  mainCommits: Set<string>,
  mergedPrHeads: ReadonlyMap<string, ReadonlySet<string>> | null,
  branch: string,
  head: string,
): boolean {
  if (mainCommits.has(head)) return true;
  if (mergedPrHeads !== null && branch !== "(detached)" && mergedPrHeads.get(branch)?.has(head)) {
    return true;
  }
  const mt = spawnSync("git", ["merge-tree", "--write-tree", baseRef, head], {
    cwd: root,
    encoding: "utf8",
  });
  return mt.status === 0 && (mt.stdout ?? "").trim() === mainTree;
}

function classifyWorktreeEntry(
  entry: WorktreeEntry,
  ctx: {
    root: string;
    baseRef: string;
    mainTree: string;
    mainCommits: Set<string>;
    mergedPrHeads: ReadonlyMap<string, ReadonlySet<string>> | null;
    callerCwd: string;
  },
): { kind: "pruned"; item: PrunedItem } | { kind: "skipped"; item: SkippedItem } {
  const branch = entry.branch ? entry.branch.replace(/^refs\/heads\//, "") : "(detached)";
  if (isInsideWorktree(ctx.callerCwd, entry.path, tryRealpath(entry.path))) {
    return { kind: "skipped", item: { path: entry.path, branch, reason: "current" } };
  }
  if (entry.locked) {
    return { kind: "skipped", item: { path: entry.path, branch, reason: "locked" } };
  }
  const status = spawnSync("git", ["--no-optional-locks", "status", "--porcelain"], {
    cwd: entry.path,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (status.status !== 0 || (status.stdout ?? "").trim() !== "") {
    return { kind: "skipped", item: { path: entry.path, branch, reason: "dirty" } };
  }
  if (
    !isWorktreeMerged(
      ctx.root,
      ctx.baseRef,
      ctx.mainTree,
      ctx.mainCommits,
      ctx.mergedPrHeads,
      branch,
      entry.head,
    )
  ) {
    return { kind: "skipped", item: { path: entry.path, branch, reason: "unmerged" } };
  }
  return { kind: "pruned", item: { path: entry.path, branch, head: entry.head.slice(0, 9) } };
}

function deletePrunedBranches(root: string, pruned: PrunedItem[]): string[] {
  const deleted: string[] = [];
  for (const item of pruned) {
    if (item.branch === "(detached)" || item.branch === "main") continue;
    if (!refExists(root, `refs/heads/${item.branch}`)) continue;
    const r = spawnSync("git", ["branch", "-D", item.branch], { cwd: root, encoding: "utf8" });
    if (r.status === 0) deleted.push(item.branch);
  }
  return deleted;
}

function removePrunedWorktrees(root: string, pruned: PrunedItem[], backgroundRm: boolean): void {
  let trashDir: string | null = null;
  pruned.forEach((item, idx) => {
    if (backgroundRm && existsSync(join(item.path, "node_modules"))) {
      if (!trashDir) {
        trashDir = resolve(root, WORKTREE_DIR, `.trash-${process.pid}-${Date.now()}`);
        mkdirSync(trashDir, { recursive: true });
      }
      renameSync(item.path, join(trashDir, `${idx}-${basename(item.path)}`));
    } else {
      rmSync(item.path, { recursive: true, force: true });
    }
  });
  execFileSync("git", ["worktree", "prune"], { cwd: root, stdio: "inherit" });
  if (!trashDir) return;
  const rmBin = existsSync("/bin/rm") ? "/bin/rm" : null;
  const child = rmBin
    ? spawn(rmBin, ["-rf", trashDir], { detached: true, stdio: "ignore" })
    : spawn(
        process.execPath,
        ["-e", "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})", trashDir],
        { detached: true, stdio: "ignore" },
      );
  child.unref();
}

export function cmdPrune(argv: string[], opts: RunOptions = {}): PruneResult {
  const log = opts.log ?? console.log;
  const { dryRun, fetch, mergedPrs, deleteBranches } = parsePruneArgs(argv);
  const root = mainRoot(opts.cwd ?? process.cwd());
  const upstream = findUpstream(readRemotes(root), REPO);
  const upstreamRemote = upstream?.remote ?? "origin";
  const baseRef = `${upstreamRemote}/main`;

  if (fetch) {
    execFileSync("git", ["fetch", upstreamRemote, "main"], { cwd: root, stdio: "inherit" });
  }

  const mainTree = git(["rev-parse", `${baseRef}^{tree}`], root);
  const mainCommits = new Set(
    git(["rev-list", baseRef], root, 64 * 1024 * 1024)
      .split("\n")
      .filter(Boolean),
  );
  const mergedPrHeads = mergedPrs ? (opts.mergedPrLookup ?? defaultMergedPrLookup)(root) : null;

  const dirs = managedDirs(root);
  const callerCwd = tryRealpath(resolve(opts.cwd ?? process.cwd()));
  const pruned: PrunedItem[] = [];
  const skipped: SkippedItem[] = [];
  const ctx = { root, baseRef, mainTree, mainCommits, mergedPrHeads, callerCwd };

  for (const entry of listWorktrees(root).slice(1)) {
    if (!isManagedPath(entry.path, dirs) || !existsSync(entry.path)) continue;
    const outcome = classifyWorktreeEntry(entry, ctx);
    if (outcome.kind === "pruned") pruned.push(outcome.item);
    else skipped.push(outcome.item);
  }

  if (!dryRun) removePrunedWorktrees(root, pruned, opts.backgroundRm !== false);
  const deletedBranches =
    !dryRun && deleteBranches ? deletePrunedBranches(root, pruned) : undefined;

  const result: PruneResult =
    deletedBranches !== undefined
      ? { base: baseRef, dryRun, pruned, skipped, deletedBranches }
      : { base: baseRef, dryRun, pruned, skipped };
  log(JSON.stringify(result, null, 2));
  return result;
}

export function cmdLs(opts: RunOptions = {}): void {
  execFileSync("git", ["worktree", "list"], {
    cwd: mainRoot(opts.cwd ?? process.cwd()),
    stdio: "inherit",
  });
}

/** CLI entry point; returns the exit status code. */
export function main(argv: string[]): number {
  const [sub, ...rest] = argv;
  try {
    if (sub === "new") cmdNew(rest);
    else if (sub === "rm") cmdRm(rest);
    else if (sub === "prune") cmdPrune(rest);
    else if (sub === "ls" || sub === undefined) cmdLs();
    else throw new Error(`Unknown subcommand \`${sub}\`; expected: new / rm / prune / ls`);
    return 0;
  } catch (err) {
    console.error(`[worktree] ${(err as Error).message}`);
    return 1;
  }
}
