# @capybara-hq/plugin-push-jpush

## 0.1.0-rc.7

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.6

### Patch Changes

- 9657063: Deliver through the kernel's push broker only. The trusted `send` implementation is removed (the
  SDK's required `send` now refuses), and neither setup nor anything else reads the credential fields:
  `apps()` reads only the public config, so it works when the kernel withholds the credentials from
  `ctx.config`. The `jpush-credentials` setup check is removed. Credentials are checked when the
  platform delivers: a refused credential is an `auth` delivery failure. Needs a kernel that brokers
  push delivery (sdk `^0.1.0-rc.111`).

## 0.1.0-rc.5

### Patch Changes

- 4d27ffd: Add brokered delivery for an isolated revision. The manifest declares the reviewed `/v3/push`
  endpoint with HTTP Basic credentials (`permissions.pushDelivery`), and the provider's `brokered`
  implementation builds uncredentialed templates, including the vendor channel fields, and classifies
  the kernel's sanitized answers. The trusted path is unchanged.
- c07e10d: Keep the deployment config inside the isolated runtime's schema subset. Android application ids
  are checked by a refinement rather than a `pattern`, and `oppo.notifyLevel` is an integer from 1 to
  16 refined to 1, 2 or 16 rather than a union of literals. The accepted values are unchanged.

## 0.1.0-rc.4

### Patch Changes

- 0db7a26: Explain JPush permissions in Chinese and English and route credentials checks and push requests through the platform's network broker.

## 0.1.0-rc.3

### Patch Changes

- 5d596bf: Publish the remaining official plugins through npm trusted publishing.

## 0.1.0-rc.2

### Patch Changes

- 97a244a: Rewrite plugin manifest descriptions as admin-facing localized `{ zh, en }` text without developer contract names or implementation details.

## 0.1.0-rc.1

### Patch Changes

- fd77b82: The deployment config is marked platform-only (unified plugin config, core#720): this plugin has no
  org-bound entry, so an org never overrides its fields.
