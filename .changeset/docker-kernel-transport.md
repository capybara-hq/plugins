---
"@capybara-hq/plugin-device-docker": patch
---

Move Docker work to the kernel transport and remove the direct Engine permission. Upgrade
the kernel and guard together, remove endpoint and egressProxyImage from deployment config,
and use only a digest-pinned sandboxImage override. The v2 supervisor accepts binary command
input and confines skills preparation to the skills volume.
