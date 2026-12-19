---
"@capybara-hq/plugin-device-e2b": patch
---

Every VM is hardened as root before its first sandbox-user command, on create, resume and every
connect. E2B's template build adds `user` with an empty password and passwordless sudo, so the
sandbox user could become root through `su user` and `sudo`. The provider locks accounts with empty
passwords (root included), locks `user` and gives it no shell, empties the admin groups, deletes
`NOPASSWD` sudoers rules and PAM's `nullok`. It then verifies that state, plus supplementary
groups, sudoers (continued rules, `visudo -c`), the su and sudo PAM stacks, setuid files and file
capabilities on every mount that is not `nosuid`, and that no login account ran a process before
the boot's first hardening. A VM that fails the check is refused.
