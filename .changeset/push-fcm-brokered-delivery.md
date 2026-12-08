---
"@capybara-hq/plugin-push-fcm": patch
---

Add brokered delivery for an isolated revision. The manifest declares the reviewed
`messages:send` endpoint with the service account exchange (`permissions.pushDelivery`), and the
provider's `brokered` implementation builds uncredentialed templates and classifies the kernel's
sanitized answers. The trusted path is unchanged.
