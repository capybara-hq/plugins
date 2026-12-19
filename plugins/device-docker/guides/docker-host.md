# Set up the Docker host

Use Docker Engine 26.0.0 or later on Linux. Install the kernel's matching device-engine
guard and sandbox proxy together. Only the guard mounts the Docker socket. Restrict proxy
access to the kernel and configure the route in the kernel's `sandbox.dockerEngine.url`.
Remove the old plugin endpoint and egress image settings before upgrading.

Register gVisor runsc with OCI seccomp support for isolated placement. Use a dedicated
egress bridge named `cap-sandbox` with container-to-container traffic disabled. Set
additional denied CIDRs for your deployment and require allowlists if needed.

Pre-pull the reviewed sandbox and egress images by digest on every node. The release tags
`ghcr.io/capybara-hq/capybara-sandbox:{{pluginVersion}}` and
`ghcr.io/capybara-hq/capybara-sandbox-egress:{{pluginVersion}}` identify the builds.
For an offline sandbox override enter the repository with its SHA-256 digest.
