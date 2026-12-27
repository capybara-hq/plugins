import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// The workflows' safety properties, like core's tools/release/test/workflow.test.ts. Breaking any
// of these could publish unreviewed versions, publish from a PR, hand publish rights to the job that
// runs `changeset version`, or let a job escape `ci-ok`.
const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), "utf8");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  needs?: unknown;
  permissions?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: unknown;
  jobs: Record<string, Job>;
}
const jobText = (j: Job) => JSON.stringify(j);
const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };

describe("release.yml", () => {
  const wf = parse(read(".github/workflows/release.yml")) as Workflow;

  it("runs on push to main and manual dispatch only, never on pull requests", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(wf.on.push).toEqual({ branches: ["main"] });
    expect(wf.permissions).toEqual({});
    expect(Object.keys(wf.jobs).sort()).toEqual(["publish", "version-pr"]);
  });

  describe("version-pr", () => {
    const job = wf.jobs["version-pr"] as Job;

    it("runs on push only in this repository and can write contents and PRs, nothing else", () => {
      expect(job.if).toContain("github.event_name == 'push'");
      expect(job.if).toContain("github.repository == 'capybara-hq/plugins'");
      expect(job.permissions).toEqual({ contents: "write", "pull-requests": "write" });
    });

    it("runs changesets/action without a publish command and never touches npm", () => {
      const cs = job.steps.filter((s) => s.uses?.startsWith("changesets/action@"));
      expect(cs).toHaveLength(1);
      expect(cs[0]?.with?.["publish-script"]).toBeUndefined();
      expect(cs[0]?.with?.publish).toBeUndefined();
      expect(cs[0]?.with?.["version-script"]).toBe("pnpm version-packages");
      expect(jobText(job)).not.toMatch(
        /NPM_TOKEN|NODE_AUTH_TOKEN|id-token|pnpm release|npm publish/,
      );
    });

    // @changesets/cli 3 in pre mode keeps consumed changesets in .changeset/pre/. changesets/action
    // v1 bundles the Changesets 2 reader, which takes every directory under .changeset/ for a
    // Changesets 1 changeset and fails on .changeset/pre/changes.md (ENOENT); v2 reads the v3 layout
    // (and refuses a CLI 2 project). v2 renamed the inputs and takes the token only as `github-token`.
    it("uses changesets/action v2, the line that reads @changesets/cli 3, pinned by commit", () => {
      const cs = job.steps.find((s) => s.uses?.startsWith("changesets/action@"));
      expect(cs?.uses).toBe("changesets/action@ae32849d5ba541f9ae29e40e22a623bc13562f51");
      expect(read(".github/workflows/release.yml")).toContain(
        "changesets/action@ae32849d5ba541f9ae29e40e22a623bc13562f51 # v2.1.2",
      );
      const root = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
      expect(root.devDependencies["@changesets/cli"]).toMatch(/^\^3\./);
      // v1 input names fail the v2 action (throwOnRenamedInputs).
      for (const v1 of ["version", "publish", "commit", "title", "branch"]) {
        expect(cs?.with?.[v1]).toBeUndefined();
      }
      expect(cs?.with?.["pr-title"]).toBe("chore: version packages");
      expect(cs?.with?.["commit-message"]).toBe("chore: version packages");
    });

    it("passes RELEASE_PR_TOKEN (or GITHUB_TOKEN) as github-token and keeps no git credentials", () => {
      const cs = job.steps.find((s) => s.uses?.startsWith("changesets/action@"));
      // v2 pushes the version commit through the GitHub API with this input; a GITHUB_TOKEN env
      // that differs from it fails the action.
      expect(cs?.with?.["github-token"]).toBe(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
        "${{ secrets.RELEASE_PR_TOKEN || secrets.GITHUB_TOKEN }}",
      );
      expect(cs?.env?.GITHUB_TOKEN).toBeUndefined();
      expect(cs?.with?.["push-with-git-cli"]).toBeUndefined();
      // Nothing pushes with git, so the checkout keeps no credentials for later steps
      // (`pnpm version-packages` runs repository scripts).
      const co = job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
      expect(co).toHaveLength(1);
      expect(co[0]?.with?.["persist-credentials"]).toBe(false);
      expect(co[0]?.with?.token).toBeUndefined();
    });

    it("versions, syncs and formats the plugin manifests, then appends the marketplace entries", () => {
      // Order matters: the packer requires plugin.json / the manifest equal to package.json, and
      // the marketplace entries carry the sha512 of those packs.
      // Formatting runs before packing, so the packed plugin.json is the formatted one.
      expect(pkg.scripts["version-packages"]).toBe(
        "pnpm build:ui && changeset version && capybara-plugin sync-versions && biome format --write . && capybara-plugin marketplace --write",
      );
    });
  });

  describe("publish", () => {
    const job = wf.jobs.publish as Job;

    it("is independent of version-pr and only reads contents (plus id-token for provenance)", () => {
      expect(job.needs).toBeUndefined();
      expect(job.if).toBe("github.repository == 'capybara-hq/plugins'");
      expect(job.permissions).toEqual({ contents: "read", "id-token": "write" });
    });

    it("uses OIDC without a token fallback and always requests npm provenance", () => {
      expect(JSON.stringify(wf).match(/NPM_TOKEN|NODE_AUTH_TOKEN/g)).toBeNull();
      const step = job.steps.find((s) => s.id === "publish");
      expect(step?.run).toMatch(/^args=\(--provenance(?: |\))/m);
    });

    it("checks out exactly github.sha without persisted credentials", () => {
      const co = job.steps.find((s) => s.uses?.startsWith("actions/checkout@"));
      expect(co?.with).toMatchObject({
        ref: ["$", "{{ github.sha }}"].join(""),
        "persist-credentials": false,
      });
    });

    it("publishes with provenance, --auto on push, --dry-run on a dry dispatch", () => {
      const step = job.steps.find((s) => s.id === "publish" || s.name === "Publish to npm");
      expect(step?.run).toContain("--provenance");
      expect(step?.run).toMatch(/"\$EVENT" = "push"[\s\S]*--auto/);
      expect(step?.run).toMatch(/"\$DRY_RUN" = "true"[\s\S]*--dry-run/);
      expect(step?.run).toContain(`pnpm release "$\{args[@]}"`);
      // The release checks every pack against .capybara-plugin/marketplace.json by default.
      expect(pkg.scripts.release).toBe("pnpm build:ui && capybara-plugin release");
    });

    it("refuses a real manual publish from any ref but main before checkout", () => {
      const [guard] = job.steps;
      expect(guard?.name).toBe("Check the ref of a manual publish");
      expect(guard?.if).toBe(
        "github.event_name == 'workflow_dispatch' && !inputs.dry_run && github.ref != 'refs/heads/main'",
      );
      expect(guard?.run).toContain("exit 1");
    });
  });
});

describe("images.yml", () => {
  const text = read(".github/workflows/images.yml");
  const wf = parse(text) as Workflow;
  const jobs = Object.entries(wf.jobs);

  it("images workflow pushes only with packages write and pinned actions", () => {
    // Never on a pull request: a PR must not push to ghcr.io.
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect((wf.on.push as { branches: string[] }).branches).toEqual(["main"]);
    // Only a version change publishes; editing the workflow itself must not tag an image.
    expect((wf.on.push as { paths: string[] }).paths).toEqual([
      "plugins/device-docker/package.json",
    ]);
    expect(wf.permissions).toEqual({});
    expect(Object.keys(wf.jobs).sort()).toEqual(["build", "plan", "publish"]);
    // A manual dispatch from another branch must not publish unreviewed code.
    expect(wf.jobs.plan?.if).toContain("github.repository == 'capybara-hq/plugins'");
    expect(wf.jobs.plan?.if).toContain("github.ref == 'refs/heads/main'");
    // No attacker-controllable context in a shell script.
    for (const [, job] of jobs) {
      for (const step of job.steps) {
        expect(step.run ?? "").not.toMatch(/github\.event|github\.head_ref/);
      }
    }
    // The plan only reads; only the jobs that push or tag get packages: write, and none gets
    // contents write or an id-token.
    expect(wf.jobs.plan?.permissions).toEqual({ contents: "read", packages: "read" });
    expect(wf.jobs.build?.permissions).toEqual({ contents: "read", packages: "write" });
    expect(wf.jobs.publish?.permissions).toEqual({ packages: "write" });
    expect(text).not.toMatch(/id-token|NPM_TOKEN|contents: write/);
    // Every action is pinned by a full commit SHA (or is a local path).
    for (const [, job] of jobs) {
      for (const step of job.steps) {
        if (step.uses) expect(step.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
    }
    // Checkouts build exactly the pushed commit and keep no credentials.
    for (const [, job] of jobs) {
      for (const co of job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"))) {
        expect(co.with).toMatchObject({
          ref: ["$", "{{ github.sha }}"].join(""),
          "persist-credentials": false,
        });
      }
    }
  });

  it("an image's digest download pattern cannot match the other image's artifacts", () => {
    const up = wf.jobs.build?.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    const down = wf.jobs.publish?.steps.find((s) =>
      s.uses?.startsWith("actions/download-artifact@"),
    );
    const images = ["capybara-sandbox", "capybara-sandbox-egress"];
    const fill = (t: unknown, image: string, arch?: string) =>
      String(t)
        .replace("$" + "{{ matrix.target.image }}", image)
        .replace("$" + "{{ matrix.arch }}", arch ?? "*");
    for (const image of images) {
      const glob = new RegExp(
        `^${fill(down?.with?.pattern, image)
          .replace(/[.+?^$()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")}$`,
      );
      for (const other of images) {
        for (const arch of ["amd64", "arm64"]) {
          expect(glob.test(fill(up?.with?.name, other, arch))).toBe(other === image);
        }
      }
    }
  });

  it("tags both images with the device-docker version and skips an existing tag", () => {
    expect(text).toContain("plugins/device-docker/package.json");
    expect(text).toContain("plugins/device-docker/image");
    expect(text).toContain("plugins/device-docker/egress-proxy");
    expect(text).toContain("imagetools inspect");
    // publish re-checks the tag right before creating it and leaves an existing one alone.
    const tag = wf.jobs.publish?.steps.find((s) => s.name === "Tag the multi-arch image");
    expect(tag?.run).toMatch(/imagetools inspect[\s\S]*exit 0[\s\S]*imagetools create/);
    expect(wf.jobs.build?.if).toBe("needs.plan.outputs.build == 'true'");
    const build = wf.jobs.build?.steps.find((s) => s.uses?.startsWith("docker/build-push-action@"));
    expect(build?.with?.platforms).toBe(["linux/$", "{{ matrix.arch }}"].join(""));
    expect(String(build?.with?.outputs)).toContain("push-by-digest=true");
  });
});

describe("ci.yml", () => {
  const wf = parse(read(".github/workflows/ci.yml")) as Workflow;

  it("only enables duration balancing for full CI runs", () => {
    const step = wf.jobs.test?.steps.find((s) => s.run?.includes("pnpm exec vitest run"));
    expect(step?.run).toContain(
      'if [ "$TOTAL" -gt 1 ] && [ -z "$DIRS" ]; then export CAPYBARA_CI_BALANCE=1; fi',
    );
    expect(step?.run).toContain('--shard="$SHARD/$TOTAL" $DIRS');
    expect(read(".github/workflows/isolated-plugins.yml")).not.toContain("CAPYBARA_CI_BALANCE");
  });

  it("ci-ok aggregates every other job", () => {
    const others = Object.keys(wf.jobs)
      .filter((j) => j !== "ci-ok")
      .sort();
    expect([...((wf.jobs["ci-ok"] as Job).needs as string[])].sort()).toEqual(others);
  });

  it("the ci job runs the plugin checks, the icon and skill checks and the marketplace check", () => {
    const text = jobText(wf.jobs.ci as Job);
    expect(text).toContain('capybara-plugin check --base \\"$(git rev-parse HEAD^1)\\"');
    expect(text).toContain(
      'capybara-plugin marketplace --check --base \\"$(git rev-parse HEAD^1)\\"',
    );
    expect(text).toContain("pnpm check:plugin-icons");
    expect(text).toContain("pnpm check:plugin-descriptions");
    expect(text).toContain("pnpm check:synced-skills");
    expect(text).toContain("pnpm check:skills-frontmatter");
    expect(text).toContain("pnpm check:skill-docs-budget");
    expect(text).toContain("pnpm check:code-quality");
    expect(text).toContain("pnpm lint");
    expect(text).toContain("pnpm typecheck");
  });
});

// While the first release is a release candidate, changesets run in pre mode, so a changeset
// versions 0.1.0-rc.0 to 0.1.0-rc.1, never to 0.1.0. The promotion PR runs `changeset pre exit`.
describe("changesets pre mode", () => {
  it("is on with the tag rc while a published plugin is a prerelease", () => {
    const slack = JSON.parse(read("plugins/slack/package.json")) as { version: string };
    if (!slack.version.includes("-")) return;
    const pre = JSON.parse(read(".changeset/pre.json")) as { mode: string; tag: string };
    expect(pre.tag).toBe("rc");
    expect(["pre", "exit"]).toContain(pre.mode);
  });
});

it("requires Docker in the CI test step that runs the agent contract", () => {
  const wf = parse(read(".github/workflows/ci.yml")) as Workflow;
  const tests = wf.jobs.test?.steps.find((s) => s.run?.includes("pnpm exec vitest run"));
  expect(tests?.env?.CAPYBARA_TEST_REQUIRE_DOCKER).toBe("1");
});
