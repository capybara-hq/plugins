---
name: writing-plugins
description: 'Use when writing, packing, checking, or releasing a plugin bundle (plugin.json, skills, connector templates, agent templates, setup guides, themes, dependencies): capybara-plugin CLI (pack, check, sync-versions, marketplace, release), marketplace.json format, and deployment import checks (sha512 integrity, content digest, npm provenance).'
---

# Writing plugins

Terms: a **plugin** is the install and distribution unit: a bundle of at most one **extension** (in-process code, `.agents/skills/writing-extensions`), skills, connector templates and agent templates (`agents/<name>.md`, sub-agents a parent agent can dispatch), possibly depending on other plugins. A deployment's **catalog** is what it imported for its orgs to install. A **marketplace** is a `marketplace.json` listing importable plugins. Every package under `plugins/*` here is a plugin holding one extension of the same name.

This skill is the author half. How the kernel imports, reviews, installs, upgrades and uninstalls plugins (the catalog, enterprise marketplaces, Claude Code plugin translation, bootstrap plugins, org install) is core's: [writing-plugins in core](https://github.com/capybara-hq/core/tree/main/.agents/skills/writing-plugins); spec `docs/superpowers/specs/2026-10-22-package-ecosystem-design.md` in core.

## Layout

A plugin is a directory, packed into an npm-pack tgz:

```
<plugin>/
  .capybara-plugin/plugin.json   the plugin manifest (required in the source; the packer adds `extension`)
  package.json                   npm metadata; `version` equals plugin.json `version`
  skills/<name>/SKILL.md …       skills (scanned unless plugin.json lists them)
  connectors/<id>.json           connector templates (scanned unless plugin.json lists them)
  agents/<name>.md               agent templates for sub-agents (scanned unless plugin.json lists them)
  src/index.ts                   extension source (optional; bundled into dist/index.mjs)
  migrations/*.sql, ui/**        extension migrations and UI files (optional)
  README.md, LICENSE, NOTICE
```

`capybara-plugin pack <dir>` validates the source `plugin.json`, bundles `src/index.ts` when it exists (a plugin without one is **declarative**: no esbuild runs and the package has no `peerDependencies`), ships `skills/**`, `connectors/*.json`, `agents/*.md`, the listed paths and icons, writes `package.json` (no `capybara` section) and the final `.capybara-plugin/plugin.json` with `extension = { entry: "./dist/index.mjs", manifest: <static extension manifest>, migrations?: "./migrations", ui?: "./ui" }`, and produces a byte-reproducible tgz. It fails early on a missing listed path, a skill directory without `SKILL.md`, an invalid `connectors/*.json` or `agents/*.md` and an empty plugin (`a plugin must contain an extension, a skill, a connector template or an agent template`).

The format and its validation are pure functions in the SDK: `parsePluginManifest`, `parseConnectorTemplateFile`, `PLUGIN_MANIFEST_LIMITS`, `validatePluginPackageJsonFor`, `validateConnectorTemplate`, `parseMarketplaceManifest`, `marketplaceEntryVersion`, `parseSkillMd`, `parseAgentTemplate`. Kernels treat a plugin as hostile input, collect every problem and write nothing until all checks pass.

**JSON Schemas**: the SDK package ships `schemas/plugin.v1.schema.json`, `connector-template.v1.schema.json` and `marketplace.v1.schema.json`; files may set `$schema` to `https://capybarahq.com/schemas/<file>`. Rules JSON Schema cannot express (path safety and nesting, uniqueness, no self-dependency, the extension's name and version equal to the plugin's, template static rules, unique `(name, version)` in a marketplace) are decided only by the SDK parsers, which `capybara-plugin pack` / `check` run.

## Toolchain (`capybara-plugin`, `@capybara-hq/plugin-tools` from npm)

Run from the repository root; relative paths resolve against the current directory. A root is a repository with `plugins/*` or a single-plugin directory.

| Command | What it does | Here |
|---|---|---|
| `capybara-plugin pack <dir>… [--all <root>] [--out <dir>]` | the packer above; byte-reproducible, so the sha512 of a pack is known before publishing; output `artifacts/plugins` | `pnpm pack-plugins` packs all |
| `capybara-plugin check [--root <dir>] [--plugins <glob>] [--base <ref>]` | every plugin check: the dependency boundary (`plugin-imports-kernel`, `plugin-imports-outside`), extension state (`plugin-timer`, `plugin-module-state`), the permission manifest (`perm-*`), packing (`plugin-pack`, `plugin-pack-dropped`), the tool design rules (`tool-description`, `tool-error-actionable`), migrations, plugin test imports (`plugin-test-imports`), release metadata (`plugin-release-metadata`); with `--base`, an edited applied migration fails (`applied-migration-edited`) | `pnpm check` |
| `capybara-plugin sync-versions [--root <dir>] [--plugins <glob>]` | copies each plugin's `package.json` version into its `plugin.json` and extension manifest (the packer requires them equal); run after `changeset version` | part of the Version Packages PR |
| `capybara-plugin marketplace --write\|--check [--base <rev>] [--root <dir>] [--file <path>] [--plugins <glob>]` | `--write` keeps one npm entry per public plugin at its current version in `.capybara-plugin/marketplace.json`, replacing the entry when the version moves (name, version, summary, homepage, permissions, `source.npm` with the sha512 of the reproducible pack); `--check` fails on a missing or extra entry (`marketplace-missing`), a stale summary or display name (`marketplace-display-stale`) or an unparsable file (`marketplace-invalid`); with `--base`, a plugin's version may only increase (`marketplace-version-decrease`) and a same version keeps its integrity, and changed entries match their packs (`marketplace-integrity`) | Version Packages PR (`--write`), CI (`--check`) |
| `capybara-plugin release [--dry-run] [--provenance] [--auto] [--root <dir>] [--plugins <pattern>]... [--marketplace <file>]` | publishes every non-private package whose version is not on npm yet, plugins as their plugin tgz, with dist tags (prerelease `next`, backport `release-<major>.<minor>`, else `latest`); `--marketplace` (default this repository's file) packs every planned plugin and checks its sha512 against that version's entry before the first publish, stopping with nothing published on a mismatch (`release.integrity_mismatch`) | release workflow |

**This repository is the official marketplace** (`https://github.com/capybara-hq/plugins.git`, read by kernels as a git marketplace). Its `.capybara-plugin/marketplace.json` is **never edited by hand**: `capybara-plugin marketplace --write` updates it in the Version Packages PR, it holds one entry per plugin at its current version (older versions stay installable by direct npm import; core's plugin-component-management spec 13.2), and `release` refuses a pack that differs from its entry. Core's bootstrap pins (`openai-compatible`, `object-store-s3`) are checked against npm and this file, so a release of a bootstrap plugin is followed by a pin update in core.

## References

| Reference | When to open |
|---|---|
| [references/manifests-and-templates.md](references/manifests-and-templates.md) | Full `plugin.json` schema (`skills` and invocation keys, `connectorTemplates`, `dependencies`, `agents`, `setupGuides`, `themes`, `extension`/`package.json` rules) and `connectors/*.json` template rules |
| [references/marketplace-and-import.md](references/marketplace-and-import.md) | `marketplace.json` format, `minKernel`, and what a deployment verifies on import (sha512 integrity, content digest, npm provenance, one review) |

## Checklist for writing a plugin

1. Write `.capybara-plugin/plugin.json` (no `extension`), `package.json` with the same version and the release metadata (`repository` `{ type: "git", url: "git+https://github.com/capybara-hq/plugins.git", directory: "plugins/<name>" }`, `description`, `license`, https `homepage`; `example-*` plugins are private), the skills and the connector templates. For a template, check the endpoint preset and `editableEndpoint` against the connector's `endpointSchema` (in a development deployment or the connector's tests).
2. `pnpm pack-plugins` (or `capybara-plugin pack plugins/<name>`) and `pnpm check`.
3. Validate with the SDK when writing files by hand: `parsePluginManifest`, `parseConnectorTemplateFile`, `parseMarketplaceManifest` return no `errors`.
4. Tests in `plugins/<name>/test`, run from the root: `pnpm exec vitest run plugins/<name>`; `pnpm verify` runs the required checks for the branch.
5. A changeset for every change that affects a release (`pnpm changeset`); the Version Packages PR then bumps versions, runs `sync-versions` and `marketplace --write`.
6. A contract change (SDK, kernel) needs a PR in `capybara-hq/core` first.
