# @capybara-hq/plugin-todo

## 0.1.0-rc.24

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.23

### Patch Changes

- 989ff3c: Declare which tools can run without per-call confirmation and what each permission is for.
  The browser asks before tab management, page script execution, site data access, and site
  permission changes. Collab asks before creating or moving an item when a workflow default
  assigns it to another member. Memory deletion also asks. Approve the new revisions to grant
  the declared silent tool permissions.

## 0.1.0-rc.22

### Patch Changes

- 96560f3: Defer database and key-value handle access until a registered handler or provider is invoked, so
  extension setup can run without an active invocation.

## 0.1.0-rc.21

### Patch Changes

- 770616a: Declare inline bilingual permission purposes for the todo tool, database tables, and conversation views.

## 0.1.0-rc.20

### Patch Changes

- 4073ea5: Backfill current todo list ownership and enable and force row security on current lists and
  snapshots. Roll out the owned-list writer before applying the migration. Resolve any lists
  without verified ownership and drain older writers before activating.

## 0.1.0-rc.19

### Patch Changes

- e5b0187: Record the authenticated organization on current todo lists and install their dark row
  security policy. Existing lists remain readable through their authorized conversation
  during the rollout.

## 0.1.0-rc.18

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.17

### Patch Changes

- c0a2e4e: Add dark PostgreSQL tenant policies to the existing tables with an organization ID.

## 0.1.0-rc.16

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.15

### Patch Changes

- 18ae911: The pinned todo card records its badge (`card.badge`, done/total such as "3/5", the same badge the
  views show), so a finished run's process head shows "Todos 3/5" after a page reload (core#928).
  Needs plugin-sdk ^0.1.0-rc.82.

## 0.1.0-rc.14

### Patch Changes

- 6cf8ccb: The todo card is the run's pinned card: `write` returns its card with `placement: "pinned"`, so
  the conversation keeps the latest list in view under the run's process block, and with `text`
  (a heading with the count done, then the checklist as a Markdown list, cut to 2000 characters on
  whole items), which channels show in the run's progress card. Needs plugin-sdk 0.1.0-rc.81; on an
  older kernel the card stays an output card.

## 0.1.0-rc.13

### Patch Changes

- 64d564f: Repacked with the core#720 toolchain (plugin-sdk 0.1.0-rc.64): the package's static manifest no
  longer carries the removed `config.org` list. No behaviour change.

## 0.1.0-rc.12

### Patch Changes

- acf43de: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.27, @capybara-hq/testing 0.1.0-rc.21,
  @capybara-hq/plugin-tools 0.1.0-rc.16 and @capybara-hq/plugin-model-fake 0.1.0-rc.28 (kernel
  0.1.0-rc.37: `model-provider@2` only, model providers opt-in per org, `FetchAttachment`).

## 0.1.0-rc.11

### Patch Changes

- 543fed0: Declare the panel, properties section and inline card with `slot` instead of the deprecated `place`,
  and drop the retired `tasks` alias view (the alias field is removed from the SDK).

## 0.1.0-rc.10

### Patch Changes

- 39ab73d: The composed Capybara icon with the plugin's function mark.

## 0.1.0-rc.9

### Patch Changes

- 2526db2: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.19 (context providers, conversation sources,
  lifecycle hooks), @capybara-hq/plugin-model-fake 0.1.0-rc.19 and @capybara-hq/testing 0.1.0-rc.17
  (pgvector test containers). No behaviour change.

## 0.1.0-rc.8

### Patch Changes

- 4a5d88e: The to-do list is titled 「待办」 / "Todos" (panel, properties section, inline card, the write's
  display summary) instead of 「任务」 / "Tasks", which read as background or scheduled tasks. The
  properties section of an empty list is a view with no blocks, which the host no longer draws, and
  an empty list carries no "0/0" badge.

## 0.1.0-rc.7

### Patch Changes

- 4210a66: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.17 (the SDK with sandbox tiers) and
  @capybara-hq/plugin-model-fake 0.1.0-rc.17. sandbox-docker and sandbox-e2b drop their local tier
  types (`SandboxTier`, `TierLimits`, `TieredSandboxLimits`, `TieredSandboxProvider`) for the SDK's
  `SandboxLimits.tier`, `update` and `limitsApplyAt`. lark and slack label the approval state
  `skipped` (the person sent a message instead of deciding).

## 0.1.0-rc.6

### Patch Changes

- 202e2c0: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.14 and @capybara-hq/plugin-model-fake
  0.1.0-rc.14 (the new UI parts).

## 0.1.0-rc.5

### Patch Changes

- bd696b4: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.11, @capybara-hq/testing 0.1.0-rc.14,
  @capybara-hq/plugin-tools 0.1.0-rc.12 and @capybara-hq/plugin-model-fake 0.1.0-rc.11 (client
  extensions).

## 0.1.0-rc.4

### Patch Changes

- f1b7696: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.10, @capybara-hq/testing 0.1.0-rc.13 and
  @capybara-hq/plugin-tools 0.1.0-rc.11 (setup guides v2).

## 0.1.0-rc.3

### Patch Changes

- 7dec2f6: Run on core plugin-sdk 0.1.0-rc.7 (testing rc.10, plugin-tools rc.8).

## 0.1.0-rc.2

### Patch Changes

- ce8d729: The plugin ships an icon (`icon.svg`): a line checklist icon.

## 0.1.0-rc.1

### Patch Changes

- 726eacb: Run on core 0.1.0-rc.4: bilingual config field labels and a display name.
