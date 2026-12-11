---
"@capybara-hq/plugin-google": patch
---

In an isolated revision, the `google-discovery` and `google-client` setup checks ask the kernel to
probe the reviewed identity policy (`ctx.net.probeIdentityPolicy()`, plugin-sdk rc.115) with the
client secret it holds, and map its closed codes to the same results; the extension never sees the
secret. In process the checks make their own requests as before.
