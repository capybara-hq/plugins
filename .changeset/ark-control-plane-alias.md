---
"@capybara-hq/plugin-ark": patch
---

Declare the `llm-gateway-control` private endpoint alias (`permissions.net.privateEndpoints`) for Ark's control plane (`controlPlaneUrl`) alongside `llm-gateway` for the data plane, so deployments can grant separate private proxy origins to both planes.
