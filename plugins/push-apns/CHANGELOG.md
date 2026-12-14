# @capybara-hq/plugin-push-apns

## 0.1.0-rc.8

### Patch Changes

- 5c55866: Require the cumulative SDK release 0.1.0-rc.130 for the updated device and extension contracts.

## 0.1.0-rc.7

### Patch Changes

- 9657063: Deliver through the kernel's push broker only. The trusted `send` implementation is removed (the
  SDK's required `send` now refuses), and neither setup nor anything else reads the credential fields:
  `apps()` reads only the public config, so it works when the kernel withholds the credentials from
  `ctx.config`. It no longer declares `fullAccess.rawEgress` or `kv`, and the `apns-credentials` setup
  check is removed. Credentials are checked when the platform delivers: a refused credential is an
  `auth` delivery failure. Needs a kernel that brokers push delivery (sdk `^0.1.0-rc.111`).

## 0.1.0-rc.6

### Patch Changes

- f5f688e: Add brokered delivery for an isolated revision. The manifest declares the reviewed production
  and sandbox endpoints (`permissions.pushDelivery`), and the provider's `brokered` implementation
  builds uncredentialed templates and classifies the kernel's sanitized answers. The trusted HTTP/2
  path is unchanged.

## 0.1.0-rc.5

### Patch Changes

- 96560f3: Defer database and key-value handle access until a registered handler or provider is invoked, so
  extension setup can run without an active invocation.

## 0.1.0-rc.4

### Patch Changes

- 04777da: Explain Apple push permissions in Chinese and English, including the direct HTTP/2 access APNs requires.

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
