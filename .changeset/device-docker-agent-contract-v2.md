---
"@capybara-hq/plugin-device-docker": patch
"@capybara-hq/plugin-device-e2b": patch
---

The sandbox image ships the in-container agent of image contract v2 under `/opt/cap`
(`/opt/cap/supervisor` and `/opt/cap/init`, core#1519): one framed dispatcher for commands,
their status, tail and kill, file reads, writes and commits, list, scan, `settle`, `harden`
and `version`, with the integrity and no-escalation checks (/workspace walked for setid files once per incarnation by `settle` and `harden`). Commands run under a root per-tag
supervisor (a child subreaper) that drops only the command to `sandbox`, with every record that
decides a stop, settle or verification written by root under `/var/lib/capybara/cmd`
(output spools root:sandbox 0640). Every subcommand starts as root and makes itself non-dumpable;
sandbox work (status, tail, file reads and writes, list, scan) runs in a child dropped to
`sandbox`, so no sandbox process can trace a dispatcher, and `version` and `harden` probe that.
Agent commands themselves stay dumpable, as before (same user, same trust). Commands get a fixed
base environment, never the dispatcher's. No setuid or setgid file is allowed outside the
allowlist, including one owned by `sandbox` or `capybara-svc`. The image
also drops PAM's `nullok` and su's `pam_rootok`.
The provider keeps its current scripts until the transport moves to the contract. The device-e2b
README's own-template recipe now passes the image directory as the build context.
