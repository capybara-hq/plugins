# @capybara-hq/plugin-memory

## 0.1.0-rc.24

### Patch Changes

- 302ff28: Wrap memory timestamps and the source conversation link in narrow detail panels.
- 5beefd9: Return keyboard focus to the original memory or the current graph or list selection when closing details after a view change.
- 7b0bd9e: Fit memory paths, descriptions and recall information in narrow lists and return keyboard focus to the selected row after closing its details.

## 0.1.0-rc.23

### Patch Changes

- 46cca76: Keep the memory graph legend visible in short landscape windows by reducing the minimum height of the two-column graph.

## 0.1.0-rc.22

### Patch Changes

- 0cdc15b: Keep the selected memory ring in view on short landscape screens by letting the graph shrink when details appear beside it. Use Tab to focus long memory details and scroll them with the keyboard.

## 0.1.0-rc.21

### Patch Changes

- a41234e: Keep agent and member filters together on narrow screens and align the memory toolbar with compact Web controls.

## 0.1.0-rc.20

### Patch Changes

- c6c82f3: Keep the memory graph stable as details load or change in narrow windows.

## 0.1.0-rc.19

### Patch Changes

- 01e9f80: Open the memory graph legend and zoom controls without resizing the graph. Zoom buttons keep
  the selected memory in place and work on touch screens.
  Fit the graph to the available detail area on supporting hosts, shorten long canvas labels,
  and use the shared view switch and empty state.
  
  Improve contrast for search snippets, byte counts and unresolved memory references.

## 0.1.0-rc.18

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.17

### Patch Changes

- 86d0769: Declare `client.realm: "inPage"` for the browser client. The client still loads in the page under
  browser full-access review, and core will require the declaration once these versions are pinned.

## 0.1.0-rc.16

### Patch Changes

- 989ff3c: Declare which tools can run without per-call confirmation and what each permission is for.
  The browser asks before tab management, page script execution, site data access, and site
  permission changes. Collab asks before creating or moving an item when a workflow default
  assigns it to another member. Memory deletion also asks. Approve the new revisions to grant
  the declared silent tool permissions.

## 0.1.0-rc.15

### Patch Changes

- 99bf4e7: Declare the model metadata caches, delayed jobs, and transactional outbox effects used by these
  extensions, with English and Chinese purposes for permission review.

## 0.1.0-rc.14

### Patch Changes

- 7a76e55: Declare inline bilingual permission purposes for the context provider, client page, memory tools, cleanup hooks, embedding model, and database tables.

## 0.1.0-rc.13

### Patch Changes

- e09bb35: Backfill Memory graph ownership and enable and force row security across the verified Memory
  table inventory. Before upgrading, deploy the release that writes owned graph rows and drain
  older embedding workers. Repair any unowned or cross-organization edges before activating.
  
  Before activation, require zero waiting, delayed or failed jobs with missing or mismatched
  `opts.capybaraScope` in `cap.memory.memory-embed`. Re-queue affected live work with its
  verified org and original schedule, then repeat the read-only queue inventory.

## 0.1.0-rc.12

### Patch Changes

- 69c8971: Record the organization on new Memory links and neighbors and add dark row security policies
  for the graph tables. Composite foreign keys bind new edges to their owning memories while
  older workers can finish with the previous nullable format.

## 0.1.0-rc.11

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.10

### Patch Changes

- c0a2e4e: Add dark PostgreSQL tenant policies to the existing tables with an organization ID.

## 0.1.0-rc.9

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.8

### Patch Changes

- 64d564f: Repacked with the core#720 toolchain (plugin-sdk 0.1.0-rc.64): the package's static manifest no
  longer carries the removed `config.org` list. No behaviour change.

## 0.1.0-rc.7

### Patch Changes

- d8fe7ba: Re-embed memories when the org's `memory.embed` model switches back to a model used before. The
  `memory-embed` job id now carries the target model and a per-memory embedding version (new column
  `embedding_version`, migration 0002), so it never collides with a job the queue still retains.

## 0.1.0-rc.6

### Patch Changes

- 1f8ff38: Model-facing text states mechanisms only: neutral example paths
  (`feedback/code-review-style.md`, `project/billing/q3-migration.md`), no "counts as a recall"
  lines, the write tool no longer repeats the memory guidance, the description limit error says
  "at most 200", and the refusal outside a one-to-one conversation says the call was refused (no "do not call").

## 0.1.0-rc.5

### Patch Changes

- acf43de: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.27, @capybara-hq/testing 0.1.0-rc.21,
  @capybara-hq/plugin-tools 0.1.0-rc.16 and @capybara-hq/plugin-model-fake 0.1.0-rc.28 (kernel
  0.1.0-rc.37: `model-provider@2` only, model providers opt-in per org, `FetchAttachment`).

## 0.1.0-rc.4

### Patch Changes

- a53a23f: On the memory page in fullscreen, one Escape does one thing: closing the open memory panel (from
  the graph) or a dropdown no longer also leaves fullscreen; the next Escape, with nothing open,
  leaves it.

## 0.1.0-rc.3

### Patch Changes

- 40cc3be: The memory page's 全屏 button fills the browser tab as an overlay of the web page instead of taking
  the display's fullscreen: the tab and the browser stay, Escape leaves it, and the page keeps its
  toolbar and panels.

## 0.1.0-rc.2

### Patch Changes

- 39ab73d: The composed Capybara icon with the plugin's function mark.

## 0.1.0-rc.1

### Patch Changes

- 81c20dd: The memory page's choices use the design system's dropdown (the client API's `Select`) instead of
  the browser's; the search field is one box whose focus ring goes round the icon and the input; a
  全屏 button takes the page to the browser's fullscreen; and a selection with no memories shows a
  compact empty state without the search, the view toggle or the fit control. Built against
  @capybara-hq/plugin-client 0.1.0-rc.5, whose client API adds `Select`.
