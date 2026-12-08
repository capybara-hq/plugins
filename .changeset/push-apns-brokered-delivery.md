---
"@capybara-hq/plugin-push-apns": patch
---

Add brokered delivery for an isolated revision. The manifest declares the reviewed production
and sandbox endpoints (`permissions.pushDelivery`), and the provider's `brokered` implementation
builds uncredentialed templates and classifies the kernel's sanitized answers. The trusted HTTP/2
path is unchanged.
