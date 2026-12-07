# @capybara-hq/plugin-push-apns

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
