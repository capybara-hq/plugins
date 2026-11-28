# Browser DevTools wave 1

Implement the approved core browser DevTools design, sections 4, 7, and 11, using the current
published SDK. Each operation uses normal browser tool dispatch, the active tab owned by the
requesting conversation, and the existing dialog and takeover checks.

## Verification and implementation order

1. In `plugins/browser/test/daemon/devtools.test.ts`, prove that the real local browser can save a
   PDF with fonts and exercise both Chromium builds. Verify clipboard capabilities before granting
   agent clipboard access. Run that file from the repo root with plain Vitest, then with
   `BROWSER_TEST_FULL_CHROMIUM=1`. PDF uses `Page.printToPDF` and bounded `IO.read` streaming to a
   private temporary file, followed by the existing exclusive workspace download writer. Refuse
   unsupported shell builds with the device upgrade hint and clean up files and CDP handles.
2. Add failing daemon tests for filtered console and network, cap and cursor behavior, and
   conversation isolation. Implement `PageLogs` in `daemon/devtools-logs.ts`, attached in
   `BrowserSession.track`. Preserve logs through tab adoption. Record console errors and network
   metadata only, and connect the existing refusal classifier to the matching request. Use 500
   entries per ring, a 20,000-character reply cap, and JSON-quoted page text.
3. Add failing form and drag tests to the same fixture. Extend `BrowserSession.exec` for
   `drag`, `drag_at` and `fill_form`. Resolve refs and validate all form pairs before any
   mutation. Test invalid pair atomicity, existing refs, no submit, and canvas drag.
4. Extend `daemon/viewport.ts`, `actions.ts`, `viewer.ts` and `session-file.ts` for each
   conversation's profile, applied from its ownership record on launch, popup, restore and adopt.
   Test two conversation sizes, restore after takeover, state on restart, and measured coordinate
   bounds. Derive panel and screencast metrics from the shown tab. Share this lifecycle for
   emulated geolocation, and apply the page permission allowlist through origin-specific CDP.
5. Add Chromium tests for actual loopback document identity, remote or opaque origin refusal,
   ref evaluation, timeout, storage filtering and hidden HttpOnly values. Implement guarded
   operations in `daemon/devtools-site.ts` using Chromium's frame tree and a unique main-world
   execution context ID. Fail closed on a navigation or origin mismatch. Use exact canonical
   origin matching. Refuse unsupported remote operations with the Capybara upgrade message.
6. Add shared wire types in `daemon/protocol.ts`, socket routing in `daemon/main.ts`, schema
   specs in `src/devtools.ts`, and declared names in `src/index.ts` as each tested operation
   lands. Assert dispatch and risk policies using the existing tool test harness. Use no new SDK
   surface. Update the browser README and add a browser changeset. Run browser Vitest and
   `pnpm verify --fast`.

## Review focus

- Browser identity can change between reading the origin and evaluating or clearing. The
  operation must pin the document or exact authorized origin, and reject opaque documents.
- HttpOnly cookie data must never enter a result. Use synthetic values in storage tests.
- A form with a bad second pair must leave a valid first field unchanged.
- PDF output must remain in the workspace downloads directory even at name collision and with
  a substituted directory. An oversized PDF leaves no partial output.
- Takeover must temporarily apply the person's profile and hand back the owning conversation's
  original viewport, including on the tab the panel is showing.
