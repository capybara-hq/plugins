import { findUpstream, parseRemoteConfig, REMOTE_URL_CONFIG_ARGS } from "./remotes.ts";
import type { Check } from "./report.ts";

export type DoctorEnv = {
  root: string;
  exec(cmd: string, args: string[]): { status: number; stdout: string };
  fileExists(p: string): boolean;
  readFile(p: string): string | null;
  isSymlinkTo(p: string, target: string): boolean;
  home: string;
  nodeVersion: string;
};

function major(version: string): number {
  return Number.parseInt(version.trim().replace(/^v/, ""), 10);
}

function checkNode(env: DoctorEnv): Check {
  const nodeMajor = major(env.nodeVersion);
  return {
    id: "node",
    title: "Node.js 24",
    status: nodeMajor === 24 ? "pass" : "fail",
    detail: `found ${env.nodeVersion}`,
    ...(nodeMajor === 24 ? {} : { fix: "Install Node.js 24 (for example with nvm, fnm or mise)." }),
  };
}

function checkPnpm(env: DoctorEnv): Check {
  const pnpm = env.exec("pnpm", ["--version"]);
  const pnpmOk = pnpm.status === 0 && major(pnpm.stdout) === 10;
  return {
    id: "pnpm",
    title: "pnpm 10",
    status: pnpmOk ? "pass" : "fail",
    detail: pnpm.status === 0 ? `found ${pnpm.stdout.trim()}` : "pnpm not found",
    ...(pnpmOk
      ? {}
      : { fix: "Install pnpm 10: corepack enable && corepack prepare pnpm@10 --activate" }),
  };
}

function checkDeps(env: DoctorEnv): Check {
  const installed = env.readFile(`${env.root}/node_modules/.pnpm/lock.yaml`);
  const lock = env.readFile(`${env.root}/pnpm-lock.yaml`);
  const depsOk = installed !== null && lock !== null && installed === lock;
  let detail = "node_modules differs from pnpm-lock.yaml";
  if (depsOk) detail = "node_modules matches pnpm-lock.yaml";
  else if (installed === null) detail = "dependencies are not installed";
  return {
    id: "deps",
    title: "Dependencies match the lockfile",
    status: depsOk ? "pass" : "fail",
    detail,
    ...(depsOk ? {} : { fix: "pnpm install" }),
  };
}

function checkDocker(env: DoctorEnv): Check {
  const docker = env.exec("docker", ["info"]);
  return {
    id: "docker",
    title: "Docker daemon reachable",
    status: docker.status === 0 ? "pass" : "fail",
    detail: docker.status === 0 ? "docker info succeeded" : "docker daemon not reachable",
    ...(docker.status === 0
      ? {}
      : { fix: "Install and start Docker; tests start their own Postgres and Valkey containers." }),
  };
}

function checkSkillsLink(env: DoctorEnv): Check {
  const linkOk = env.isSymlinkTo(`${env.root}/.claude/skills`, "../.agents/skills");
  return {
    id: "skills-link",
    title: ".claude/skills symlink",
    status: linkOk ? "pass" : "fail",
    detail: linkOk
      ? ".claude/skills -> ../.agents/skills"
      : ".claude/skills is not a symlink to ../.agents/skills",
    ...(linkOk
      ? {}
      : {
          fix: "Run `git config core.symlinks true` and re-checkout the file: rm -rf .claude/skills && git checkout -- .claude/skills",
        }),
  };
}

function checkGitHooks(env: DoctorEnv): Check {
  const hooksPath = env.exec("git", ["config", "--get", "core.hooksPath"]);
  const hooksVal = hooksPath.stdout.trim();
  const hooksOk = hooksPath.status === 0 && hooksVal === ".githooks";
  let detail = "core.hooksPath is not set (.githooks are inactive)";
  if (hooksOk) detail = "core.hooksPath is .githooks";
  else if (hooksPath.status === 0 && hooksVal !== "") {
    detail = `core.hooksPath is "${hooksVal}", expected ".githooks"`;
  }
  return {
    id: "git-hooks",
    title: "Git branch-safety hooks",
    status: hooksOk ? "pass" : "fail",
    detail,
    ...(hooksOk ? {} : { fix: "node .githooks/install.mjs --force" }),
  };
}

function checkRemotes(env: DoctorEnv): Check {
  const remotes = parseRemoteConfig(env.exec("git", REMOTE_URL_CONFIG_ARGS).stdout);
  const upstream = findUpstream(remotes, "plugins");
  let detail: string;
  if (upstream === null) {
    detail =
      "no remote points to github.com/capybara-hq/plugins (accepted URL forms: https://github.com/capybara-hq/plugins, git@github.com:capybara-hq/plugins, ssh://git@github.com/capybara-hq/plugins)";
  } else if (upstream.fork) {
    detail = `fork clone; upstream is "${upstream.remote}"`;
  } else {
    detail = 'main repository; upstream is "origin"';
  }
  return {
    id: "remotes",
    title: "Upstream remote",
    status: upstream !== null ? "pass" : "fail",
    detail,
    ...(upstream === null
      ? { fix: "git remote add upstream https://github.com/capybara-hq/plugins.git" }
      : {}),
  };
}

function checkGitIdentity(env: DoctorEnv): Check {
  const name = env.exec("git", ["config", "user.name"]);
  const email = env.exec("git", ["config", "user.email"]);
  const identityOk =
    name.status === 0 &&
    name.stdout.trim() !== "" &&
    email.status === 0 &&
    email.stdout.trim() !== "";
  return {
    id: "git-identity",
    title: "Git identity",
    status: identityOk ? "pass" : "fail",
    detail: identityOk
      ? `${name.stdout.trim()} <${email.stdout.trim()}>`
      : "git user.name or user.email is not set",
    ...(identityOk
      ? {}
      : {
          fix: 'git config --global user.name "Your Name" && git config --global user.email "you@example.com"',
        }),
  };
}

function checkGh(env: DoctorEnv): Check {
  const ghVersion = env.exec("gh", ["--version"]);
  const ghAuth = ghVersion.status === 0 ? env.exec("gh", ["auth", "status"]) : null;
  const ghOk = ghAuth !== null && ghAuth.status === 0;
  let detail = "gh is not logged in";
  if (ghAuth === null) detail = "gh not installed";
  else if (ghOk) detail = "gh is authenticated";
  return {
    id: "gh",
    title: "GitHub CLI logged in",
    status: ghOk ? "pass" : "warn",
    detail,
    ...(ghOk
      ? {}
      : {
          fix:
            ghAuth === null
              ? "Install the GitHub CLI (https://cli.github.com), then run `gh auth login`."
              : "gh auth login",
        }),
  };
}

function checkLiveApiEnv(env: DoctorEnv): Check {
  const hasEnv = env.fileExists(`${env.home}/.capybara-test.env`);
  return {
    id: "live-api-env",
    title: "Live API test env file",
    status: hasEnv ? "pass" : "skip",
    detail: hasEnv
      ? "~/.capybara-test.env present"
      : "~/.capybara-test.env not found (optional, live API tests only)",
  };
}

export async function runDoctor(env: DoctorEnv): Promise<Check[]> {
  return [
    checkNode(env),
    checkPnpm(env),
    checkDeps(env),
    checkDocker(env),
    checkSkillsLink(env),
    checkGitHooks(env),
    checkRemotes(env),
    checkGitIdentity(env),
    checkGh(env),
    checkLiveApiEnv(env),
  ];
}
