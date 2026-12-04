---
"@capybara-hq/plugin-device-docker": patch
---

Devices run under gVisor's runsc by default: the deployment config's `runtime` defaults to `runsc`
instead of `runc`, so model code from every org no longer shares the host kernel unless the super
admin opts out with `runtime: "runc"`. A Docker daemon without runsc registered now fails `create`
with an error naming `extensionConfig."device-docker".runtime` and the runc opt-out. Deployments
whose daemon has no runsc must register it or set `runtime: "runc"` before upgrading.
