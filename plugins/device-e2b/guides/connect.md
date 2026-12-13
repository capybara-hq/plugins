# E2B device

An E2B device is a sandbox (a microVM) at E2B, set up by the super admin. Its files are kept while
it is paused, until you delete the device; the microVM itself is the sandbox your agents work in,
and it is paused when idle and resumed on the next use.

Give it a name, then create it.

E2B metadata service reachable, returns 401 without a token; full isolation not claimed. See the [documented limitation](https://github.com/capybara-hq/plugins/issues/521).
