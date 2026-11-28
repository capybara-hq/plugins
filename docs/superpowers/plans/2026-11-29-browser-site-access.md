# Browser site access in the plugin

Implement the Browser portion of core PR #1142, §5 and §6, on the merged wave 1 daemon. The extension raises the kernel crossing. The device daemon checks exact action, origin and detail on the call where it acts.

1. Add failing fixture assertions in `plugins/browser/test/daemon/devtools.test.ts` for remote challenge, exact approval, wrong hash or action, origin change, remembered grant and request-local expiry. The fixture hosts only synthetic pages mapped to the local server. Include remote storage and clipboard permission preflight, opaque refusal and a renderer navigation during a call.
2. Add the SDK-compatible fields to `daemon/protocol.ts`. A `site_access` failure can carry one bounded `siteAccess` challenge. A trusted request can carry one `siteAccess` approval and the tree's complete `siteGrants` set. Match approval first when supplied. Otherwise require a matching live grant or report a challenge. An unidentifiable origin cannot produce an ask.
3. Gate the operations in `daemon/devtools-site.ts` and `daemon/actions.ts`. Keep the existing unique execution context and document checks, start no operation before approval, and reject a changed document before dispatch even when a grant applies. Never expose HttpOnly values. Preserve explicit access to loopback localStorage and reject an explicitly named remote origin unless it is active.
4. Once the published SDK contains `siteAccess`, use its types directly. Send only kernel-owned approval and grants in `src/browser.ts`. Pass one validated daemon challenge to `requestSiteAccess` and return an actionable pending message. Add owner-only list and revoke routes plus a localized panel list. Keep this work behind the official SDK dependency upgrade.
5. Run the focused tests against both Mac Chromium builds, the browser test suite, and `pnpm verify --fast`. Add the browser changeset.

## Review focus

- Once approvals can never match a different action, document origin or effective input.
- The daemon retains no grant after its request. An ordinary request following a granted call must ask again if the grant is absent.
- A stale once approval refuses even if the new origin is loopback or has a remembered grant.
- A missing, opaque or malformed origin cannot produce an approval card.
- A multi-permission call cannot apply any effects before a required clipboard approval.

## Published SDK integration

- Install the published SDK containing `SiteAccessApproval`, `SiteAccessAsk`, and
  `SiteGrantView`. Set the browser extension's SDK range and use the SDK types in the browser
  protocol and server dependencies.
- In `plugins/browser/src/index.ts`, declare `permissions.deviceAccess.siteAccess` and
  wire `requestSiteAccess`, `siteGrants`, and `revokeSiteGrant` through the existing
  `ctx.deviceAccess` wrappers. Then remove the provisional optional dependencies and read
  the approval directly from `ToolCallContext.siteAccess`.
- Run the plugin checks against the published dependency, and verify the release build
  declares and registers both embed routes. The daemon receives only approval data from the tool
  context and current grants from the SDK. Panel revocation affects the next daemon request.
