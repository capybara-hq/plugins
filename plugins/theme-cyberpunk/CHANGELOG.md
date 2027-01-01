# @capybara-hq/plugin-theme-cyberpunk

## 0.1.0-rc.25

### Patch Changes

- 56eec0a: Wrap narrow startup messages and enlarge the touch targets for skipping startup and changing sound in the Cyberpunk theme.

## 0.1.0-rc.24

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.23

### Patch Changes

- 86d0769: Declare `client.realm: "inPage"` for the browser client. The client still loads in the page under
  browser full-access review, and core will require the declaration once these versions are pinned.

## 0.1.0-rc.22

### Patch Changes

- e9fe551: Declare inline bilingual permission purposes for the client bundle and UI components.

## 0.1.0-rc.21

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.20

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.19

### Patch Changes

- 12c390a: Move to plugin-sdk 0.1.0-rc.84, whose `ModelInfo.cache` replaces `capabilities.caching`. The models
  no longer report `caching`; the per-model cache declaration follows in the next changes.
  
  The cyberpunk theme drops its rule for the removed `status-bar` part, which the new host no
  longer knows.

## 0.1.0-rc.18

### Patch Changes

- 5d9f131: The run HUD's key column is 12ch wide (was 10ch), so the info icon after "工具调用" is no longer
  clipped where the CJK font is wide.

## 0.1.0-rc.17

### Patch Changes

- 0a7495d: The run HUD reads cleanly under any theme: the status dot and the signal meter render only while the
  cyberpunk theme is active (under another theme they were empty boxes that indented the status row
  and left a gap above the list), the ticker appears once a run has been seen instead of a
  `T+--:--.-` placeholder, and the sound switch moves from the crowded status row to its own row
  below the list.

## 0.1.0-rc.16

### Patch Changes

- 64d564f: Repacked with the core#720 toolchain (plugin-sdk 0.1.0-rc.64): the package's static manifest no
  longer carries the removed `config.org` list. No behaviour change.

## 0.1.0-rc.15

### Patch Changes

- 27e5449: Run HUD: the sound control is a Switch at the right end of the status row (volume icon + "Sound"),
  the layout uses design Stacks so it reads well without the theme, and the counts footnote and the
  reduced-motion note moved into tooltips (the info icon after Tools; the switch's description).
  Needs `@capybara-hq/plugin-client` 0.1.0-rc.9.

## 0.1.0-rc.14

### Patch Changes

- 5a34da5: The composer's mobile form (below 600, or touch): the focus line wraps only the pill
  (`composer.box`), not the settings chip row above it; the pill takes a text field's chamfered
  corners, matching the send button's, instead of a round pill beside a square send; the chip keeps
  its own button style, and the run lights and the waiting outline follow the pill. Focus above 600
  lights the composer while its text box has focus, not while a picker has. Needs the
  `composer.box`, `composer.send` and `composer.options` UI parts (plugin-sdk 0.1.0-rc.54 and the
  core release that ships it).

## 0.1.0-rc.13

### Patch Changes

- 4c87af2: App icons (512 px, plus a maskable one) for the home screen and the web manifest, and the
  `cyberbara` agent avatar preset in place of the built-in `capybara` one (`hideAvatarPresets`).

## 0.1.0-rc.12

### Patch Changes

- 7f3922a: Cut the chamfered corners in Safari too: without `corner-shape` (off in Safari through 27.x) the
  parts are cut with a clip-path that keeps glows and focus rings along the straight edges, and the
  cut border is drawn back on the diagonal.
- ef2754c: Keep the focus ring of a control flush with the edge of the reply being written whole in Safari,
  which has no `overflow-clip-margin`: the run clip there comes from `clip-path: inset(-4px)`.

## 0.1.0-rc.11

### Patch Changes

- 39ab73d: The composed Capybara icon with the plugin's function mark.

## 0.1.0-rc.10

### Patch Changes

- 2526db2: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.19 (context providers, conversation sources,
  lifecycle hooks), @capybara-hq/plugin-model-fake 0.1.0-rc.19 and @capybara-hq/testing 0.1.0-rc.17
  (pgvector test containers). No behaviour change.

## 0.1.0-rc.9

### Patch Changes

- f5beaba: The page no longer shows before the boot screen: on the first workspace document of a sign-in
  (`sign-in=new`) the boot backdrop covers the shell from the first paint until the boot component is
  in.

## 0.1.0-rc.8

### Patch Changes

- f147822: No glowing write head under the reply being written; the scan beam over it stays.

## 0.1.0-rc.7

### Patch Changes

- e4ebe8d: Drop the run-colour line on the properties panel's edge: the cards' chamfered corners showed it as
  stray ticks between the sections. The run HUD keeps its own status bar.

## 0.1.0-rc.6

### Patch Changes

- a30c005: Drop the line under the sidebar brand row: it sat tight under the logo and did not line up with the
  title bar's bottom edge.
- b9d1a4c: Calmer runs: the band of light that swept down the whole screen while a run goes is gone, and so
  is the brightening of the scanlines; the scanlines and the vignette stay static. The title bar
  light, the HUD equalizer and `T+` timer, the beam and write head on the reply being written and
  the composer light stay. Focus rings next to the reply or in the composer are no longer clipped
  while those effects run (`overflow-clip-margin`). The README states the requirement: core
  0.1.0-rc.19 or later (`@capybara-hq/plugin-client` ^0.1.0-rc.4).

## 0.1.0-rc.5

### Patch Changes

- 8f940a3: Every rule now applies through `:root:has(theme token)`, so dialogs, menus, ⌘K, the properties sheet
  and the drawer (portaled out of the shell) are themed too. New run effects, all transform and
  opacity and off under reduced motion: an equalizer HUD with a `T+` ticker, a light along the title
  bar edge, brighter scanlines, and on the parts themselves a scan beam and write head over the
  reply being written (`message.assistant` with `aria-busy`) and a light along the composer; a calm
  cyan pulse while waiting; one red glitch on failure. Nothing is measured from script, and modals
  cover the effects. The boot screen plays once per sign-in (`useSignIn()`; plugin-client 0.1.0-rc.3
  is the dev and peer dependency, so it needs a host with core #156), lines its statuses up and ends
  like a CRT switching off. The brand lays itself out by the `panel` the host passes. New parts get
  the look: chamfered user bubbles, code blocks, menus, stat cards, segmented controls, agent chips,
  switches (square knob that reads when off) and the org initial (a neon tag); the selected agent
  chip has a neon edge. HUD: localized role, "—" for counts it has not seen. Readability: brighter
  `faint` and `line`, input borders at 3:1 or more on page, panel and raised grounds, one yellow
  focus colour, neon text selection, a lighter vignette, a rarer and lighter glitch, no uppercase on
  primary buttons; the theme copy says chamfered (切角).

## 0.1.0-rc.4

### Patch Changes

- 537d89e: Polish: every chamfered part (buttons of every variant, cards, sections, dialogs, the composer, the
  boot screen) is bevelled with `corner-shape: bevel`, so borders and focus rings follow the diagonal
  instead of stopping at a clipped corner. The run-state edges are soft: the title bar's bottom edge
  fades out toward both ends with a slow bright segment sweeping along it during a run (static under
  reduced motion), the properties panel edge matches, and the waiting composer gets a soft line and
  glow. The favicon / plugin icon has a transparent ground and the logo's cyan offset.

## 0.1.0-rc.3

### Patch Changes

- 56efcf9: Keep a gap between the active conversation's bar and its title, and drop the user message bar that
  sat far from the bubble.

## 0.1.0-rc.2

### Patch Changes

- 5954f9e: Client components, overlays and a suggested appearance (UI customization L1-L3): a run-state HUD in
  the conversation properties panel with an opt-in synthesized sound toggle, scanlines and a
  once-per-session boot screen over the workspace, a glitch CYBERBARA wordmark for the sidebar brand,
  a cyberpunk new-conversation hero, chamfered parts and run-state colours in plugin CSS, all scoped
  to the cyberpunk theme and honouring reduced motion. `suggestedAppearance` names the theme and the
  `shell.brand` / `conversation.empty` replacements. Built against @capybara-hq/plugin-sdk
  0.1.0-rc.11, @capybara-hq/plugin-client 0.1.0-rc.1 and @capybara-hq/plugin-tools 0.1.0-rc.12.

## 0.1.0-rc.1

### Patch Changes

- f1b7696: Build and test against @capybara-hq/plugin-sdk 0.1.0-rc.10, @capybara-hq/testing 0.1.0-rc.13 and
  @capybara-hq/plugin-tools 0.1.0-rc.11 (setup guides v2).
