---
"@capybara-hq/plugin-push-jpush": patch
---

Add brokered delivery for an isolated revision. The manifest declares the reviewed `/v3/push`
endpoint with HTTP Basic credentials (`permissions.pushDelivery`), and the provider's `brokered`
implementation builds uncredentialed templates, including the vendor channel fields, and classifies
the kernel's sanitized answers. The trusted path is unchanged.
