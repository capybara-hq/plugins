---
"@capybara-hq/plugin-device-e2b": patch
---

Every VM is hardened as root before its first sandbox-user command, on create, resume and every
connect. E2B's template build adds `user` with an empty password and passwordless sudo, so the
sandbox user could become root through `su user` and `sudo`. The provider locks accounts with empty
passwords (root included), locks `user` and gives it no shell, empties the admin groups, deletes
`NOPASSWD` sudoers rules and PAM's `nullok`. It then verifies that state and the setuid allowlist,
and refuses a VM that fails the check.
