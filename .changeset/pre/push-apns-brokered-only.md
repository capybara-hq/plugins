---
"@capybara-hq/plugin-push-apns": patch
---

Deliver through the kernel's push broker only. The trusted `send` implementation is removed (the
SDK's required `send` now refuses), and neither setup nor anything else reads the credential fields:
`apps()` reads only the public config, so it works when the kernel withholds the credentials from
`ctx.config`. It no longer declares `fullAccess.rawEgress` or `kv`, and the `apns-credentials` setup
check is removed. Credentials are checked when the platform delivers: a refused credential is an
`auth` delivery failure. Needs a kernel that brokers push delivery (sdk `^0.1.0-rc.111`).
