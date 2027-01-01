# Plugin UI layout and verification

Start with the smallest surface that lets someone finish the task. The examples below
link to running implementations in this repository. The [extension UI guide](../.agents/skills/writing-extension-ui/SKILL.md)
covers registration, permissions and the host protocol.

## Choose a surface

| Task | Surface | Working example |
| --- | --- | --- |
| Browse, filter and return to a record | A page component with one host page template per route | [Projects and items](../plugins/collab/src/client/router.tsx) |
| Explore a graph and inspect the selected node | A page with a list alternative and a detail panel | [Memory](../plugins/memory/src/client/page.tsx) |
| Inspect a conversation without leaving it | A panel for the work and a short properties section for facts | [Item panel and properties](../plugins/collab/src/client/panel.tsx) |
| Show structured progress in several places | A schema view for each placement | [Task panel, section and result card](../plugins/todo/src/index.ts) |
| Present a remote frame or render a file | An approved embed within the host surface | [Browser panel](../plugins/browser/ui-src/panel/panel.ts), [file preview](../plugins/file-preview/ui-src/app/main.ts) |
| Decorate a shell | A registered contribution that respects focus, hit testing and motion preferences | [Overlay](../plugins/theme-cyberpunk/src/overlay.tsx) |

The host sets a minimum role for each slot. An `org.page` starts at member.
A `conversation.panel` starts at guest within an accessible conversation and
opens as a drawer on compact screens. A contribution may require a higher role.
Check the effective permission before showing an action that links out of a panel.
A guest who can read a conversation may lack access to the destination page.

## Build a page and its smaller companions

The [collab client entry](../plugins/collab/src/client.tsx) binds these components.
Keep each ID consistent with the server contribution, permissions and client registration.
The following excerpt assumes the imports from that file.

```tsx
export default defineClientExtension({
  name: "collab",
  components: {
    projects: defineComponent("org.page", ProjectsPage),
    "item-panel": defineComponent("conversation.panel", ItemPanel),
    "item-properties": defineComponent("conversation.properties.section", ItemProperties),
    "agent-items": defineComponent("agent.detail.section", AgentItems),
  },
});
```

1. Read page parameters with `usePageParams`. In the projects route, no parameters
   open the index, `?project=APP` selects its board, `?project=APP&view=list`
   selects its table, and `?item=APP-1` opens the record. Substitute a real project
   key. Verify a direct load and browser Back for each transition.
2. Import templates and controls from `@capybara-hq/plugin-client`. The
   [index](../plugins/collab/src/client/projects-list.tsx) puts the title, count and
   permitted create action in the ListPage header. It filters by name, key and
   description. Keep the identity visible beside a pending decision or status.
   Test the longest translated action and a long unbroken key together.
3. Scope reads to the component and viewer. Follow the [query handlers](../plugins/collab/src/page/queries.ts)
   and [contract](../plugins/collab/src/page/contract.ts) from the view back to the server.
   Check authority again on each write. A hidden control cannot enforce access.
   Test a direct link after the viewer loses access.
4. Use the panel for decisions, status and a route back to the record. Keep the
   properties section short. In a schema contribution, distinguish a live list
   from a pinned result. The task card reads the call's snapshot when available
   and falls back to the current list when the key or snapshot is missing.
5. Keep selection reachable in both a wide graph and its compact list. Follow
   [list navigation](../plugins/memory/src/client/page/list-view.tsx) and
   [detail controls](../plugins/memory/src/client/page/detail-panel.tsx).
   Verify focus after closing details and after filtering out the selected node.

## Check the embed and WebView boundary

Use the host's page template for a plugin page. Keep custom rendering inside its
approved surface. Use each embed ticket only on the surface for which the host
issued it. When switching surfaces, obtain the appropriate ticket. Keep tickets
out of logs, screenshots and API calls to the kernel.

- Apply the host locale, theme and tokens at initialization and handle changes while
  open. Resize the surface during a translation change. Check for clipped or
  unreachable controls with the virtual keyboard open.
- In a browser panel, verify the frame's scale and margins before mapping pointer
  coordinates. Test an edge click, a tab switch, Escape and return of control
  using a synthetic frame. A live browser handoff requires separate verification.
- For a preview, use [the previewer registry](../plugins/file-preview/src/previewers.ts)
  to identify the renderer. Check empty, malformed, oversized and valid inputs.
  Verify recovery after a worker failure. Wait for rendered content before capturing
  evidence. The outer iframe can be visible while the body is still empty.

## Reproduce and record

Run these focused checks from the plugins repository root with dependencies installed.

```sh
CAPYBARA_TEST_NO_SHARED=1 pnpm exec vitest run plugins/collab/test/client plugins/memory/test/client.test.ts plugins/local-agents/test/client.test.ts
CAPYBARA_TEST_NO_SHARED=1 pnpm exec vitest run plugins/browser/test/panel/panel.test.ts plugins/file-preview/test/app-shell.test.ts plugins/theme-cyberpunk/test/client-overlay.test.ts
```

The [project page tests](../plugins/collab/test/client/pages.test.ts) exercise route
selection and template count. The [overlay tests](../plugins/theme-cyberpunk/test/client-overlay.test.ts)
show how to use `renderWithFakeHost` for motion preferences. These tests cannot
establish browser layout, installation compatibility or physical input behavior.

For each placement, record the plugin revision, installed package version, host build,
contribution ID, role, data source, entry path, actions and observed result. Use a
local test host with the intended plugin version. Identify any substituted service or
fixture. Repeat the same inputs before and after a fix and link both screenshots.

| Probe | Evidence to keep |
| --- | --- |
| 320 and 390 px, 599/600 and 840/841 px, a wide desktop | Readable identity and state, reachable actions, no unintended page scroll on the horizontal axis |
| English and Chinese, light and dark, reduced motion | Translated actions, visible focus and selection, stable theme changes |
| Empty, loading, failure, retry, populated and read-only | What the viewer can do next and whether the previous selection survives |
| Keyboard, touch, zoom and a screen reader | Focus order, accessible names, status announcements and a way back |
| Desktop shell and physical mobile WebView | Shell version, safe areas, keyboard and return path, with emulation recorded separately |

Keep untested combinations open. A schema fixture, a client running with a fake host,
and an installed plugin on a particular host build establish different facts.
