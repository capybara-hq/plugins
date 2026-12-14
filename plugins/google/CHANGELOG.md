# @capybara-hq/plugin-google

## 0.1.0-rc.10

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.9

### Patch Changes

- 9681b50: In an isolated revision, the `google-discovery` and `google-client` setup checks ask the kernel to
  probe the reviewed identity policy (`ctx.net.probeIdentityPolicy()`, plugin-sdk rc.115) with the
  client secret it holds, and map its closed codes to the same results; the extension never sees the
  secret. In process the checks make their own requests as before.

## 0.1.0-rc.8

### Patch Changes

- baa4b77: Declare a reviewed identity policy for Sign in with Google (`permissions.identityPolicy`). In an
  isolated revision the kernel exchanges the code with the client secret and verifies the ID token
  against Google's endpoints. It maps `hd` as the tenant and marks the email verified only with an
  `hd` claim or for a `gmail.com` address. The plugin then applies its hosted-domain gate and returns
  the kernel's evidence; the authorize URL there has no single-domain `hd` hint. The deployment config
  now fits the isolated config subset: allowed domains are checked by a refinement and deduplicated
  when read. The in-process sign-in is unchanged.

## 0.1.0-rc.7

### Patch Changes

- 0b2c91a: Explain Google sign-in permissions in Chinese and English and route token exchange, signing-key retrieval, and setup checks through the platform HTTP client.

## 0.1.0-rc.6

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.5

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.4

### Patch Changes

- 2396551: Sign in with Google declares its tenant (the Workspace primary domain, placeholder `example.com`, with
  `consumer` never trusted), so the admin console labels trusted domains and refuses `consumer`. The
  sign-in guide and README turn the login on in the extension page's 「登录」 section (or
  `login-sources.update`) instead of the removed `auth.loginSources` / `auth.trustedIdentitySources`, and
  say that an unlinked account goes to the link page by default. Needs `@capybara-hq/plugin-sdk`
  0.1.0-rc.77 and kernel 0.1.0-rc.94.
- f535a1e: Slack and Lark ship a platform setup guide for their sign-in (`slack-sign-in`, `lark-sign-in`,
  place `extension-deployment`) with the callback URL filled in; the Google sign-in guide now says
  that `auth.loginSources` is kernel config, not a platform setting.

## 0.1.0-rc.3

### Patch Changes

- 6cb229b: Connector template descriptions in English and Chinese (`{ en, zh }`, plugin-sdk 0.1.0-rc.65), so a
  deployment shows each template's description in the page language.
- fd77b82: The deployment config is marked platform-only (unified plugin config, core#720): this plugin has no
  org-bound entry, so an org never overrides its fields.

## 0.1.0-rc.2

### Patch Changes

- 19123cd: Connector-template setup guides name their templates as `templates: [...]` (plugin-sdk
  0.1.0-rc.60 replaced the single `template` key).

## 0.1.0-rc.1

### Minor Changes

- 08b152a: Google Workspace (Gmail, Drive, Calendar, Sheets, Docs, Slides) and BigQuery connector templates on connector-mcp, each with a setup guide; needs kernel 0.1.0-rc.68 or newer
