# Writing plugins: Marketplaces and deployment import checks

Part of [SKILL.md](../SKILL.md).

## Marketplaces (`marketplace.json`)

```json
{
  "$schema": "https://capybarahq.com/schemas/marketplace.v1.schema.json",
  "schemaVersion": 1,
  "name": "Acme plugins",
  "owner": { "name": "Acme", "url": "https://acme.example" },
  "plugins": [
    {
      "name": "crm",
      "summary": { "en": "CRM tools" },
      "version": "1.2.0",
      "minKernel": "0.1.0",
      "permissions": { "keys": ["db"], "sensitive": [] },
      "source": { "npm": { "package": "@acme/plugin-crm", "version": "1.2.0", "integrity": "sha512-…" } }
    }
  ]
}
```

- Unknown fields are dropped (forward compatible). One entry is one version: `(name, version)` is unique, where the version is `version`, else `source.npm.version`; a marketplace offering several versions lists the plugin once per version. When both are given they must be equal.
- `source` is exactly one of `{ npm: { package, version, integrity } }` (exact version, sha512 SRI), `{ archive: { url, integrity } }` (https, sha512 or sha256 SRI), `{ path }` (read from a git marketplace's own repository) or `{ git: { url, ref?, commit?, path? } }` (read at the pinned `commit`, else the `ref`'s head at import).
- `permissions` is display only; a deployment warns when it differs from the package.
- `minKernel`: an entry needing a newer kernel is listed as incompatible.
- To require a kernel version for marketplace installs, set `"capybara": { "minKernel": "0.1.0-rc.204" }` in the plugin's `package.json`. Use the first kernel release that supports the plugin. The optional value must be an exact semver version (up to 256 characters). Omit it when there is no minimum.
- `capybara-plugin marketplace --write` copies the minimum when generating a new version's entry. A source edit leaves the listed version's minimum unchanged. `--check --base <rev>` checks new entries against their packages and protects published minima. Change a minimum through a new plugin version. This check applies to marketplace installs only.
- Tests: `startFakeMarketplace({ manifest })` from `@capybara-hq/testing` serves `/marketplace.json`.

## What a deployment checks when it imports your plugin

- **Integrity**: downloads are always verified against the marketplace entry's integrity (or npm `dist.integrity` for a direct npm import), never other npm metadata; a mismatch refuses the import. That is why packs must be byte-reproducible and the marketplace entries come from `capybara-plugin marketplace --write`.
- **Content digest**: every import records a sha256 over the plugin's files. Other content at an already imported version becomes `<version>+git.<sha12>` / `+sha256.<12>` and never overwrites the imported one, so **bump the version for every content change**.
- **Provenance**: for npm sources the registry's attestation ("built from `repository`@`commit` by `workflow`") is shown at review, display only, never a refusal. `capybara-plugin release --provenance` produces it, which needs `repository.url` and `repository.directory` to match the repository (`plugin-release-metadata`).
- **One review**: the admin sees the extension's permissions and migration warnings, every skill with its body, every connector and agent template, and the dependencies before confirming. Changes in permissions or migration warnings in a new version need re-approval (`.agents/skills/writing-extensions`).
- A tgz in the pre-0.1.0 format (a `capybara` section in `package.json`, no `.capybara-plugin/plugin.json`) is an ordinary invalid package (422 `catalog.invalid_manifest`, the message names the missing `.capybara-plugin/plugin.json`); repack it.
