---
"@capybara-hq/plugin-object-store-s3": patch
---

Provide a brokered object store (`BrokeredObjectStore`, `transport: "s3"`) to `object-store@1`
instead of building an S3 client: the plugin only sequences each operation's steps, and the
kernel's isolated host signs and performs every S3 request with the reviewed deployment config
through the plugin's `ctx.net` (the `object-store` private endpoint alias). The plugin no longer
holds an S3 client, credentials or a request handler, and drops its `@aws-sdk/*` dependencies. The
deployment config and the private endpoint alias are unchanged. Breaking: requires a kernel with
permission catalog 15, which runs this store isolated (capybara-hq/core#1519, P5.2); an older
kernel cannot use it.
