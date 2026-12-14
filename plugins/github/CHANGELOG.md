# @capybara-hq/plugin-github

## 0.1.0-rc.7

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.6

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.5

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.4

### Patch Changes

- 6cb229b: Connector template descriptions in English and Chinese (`{ en, zh }`, plugin-sdk 0.1.0-rc.65), so a
  deployment shows each template's description in the page language.

## 0.1.0-rc.3

### Patch Changes

- 19123cd: Connector-template setup guides name their templates as `templates: [...]` (plugin-sdk
  0.1.0-rc.60 replaced the single `template` key).

## 0.1.0-rc.2

### Patch Changes

- 2526db2: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.19 (context providers, conversation sources,
  lifecycle hooks), @capybara-hq/plugin-model-fake 0.1.0-rc.19 and @capybara-hq/testing 0.1.0-rc.17
  (pgvector test containers). No behaviour change.

## 0.1.0-rc.1

### Patch Changes

- 5554a58: Drop the `github-pat` template (a member-pasted personal access token): the `github` template's
  OAuth through a GitHub App gives expiring tokens, per-installation repositories and admin control.
