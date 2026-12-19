import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The system PATH the provider gets in the fake E2B tests (`E2BSandboxTestOptions.systemPath`):
 * the fake runs commands on this machine as one user, so `runuser` and `setsid` are shims that
 * only exec the rest (like the fake's own), `timeout` is the machine's GNU timeout (`gtimeout` on
 * macOS), then the machine's PATH. In a real VM it is the root-owned system directories.
 * The shims live under the plugin's node_modules, not the OS temp directory: the fake maps env
 * values starting with `/tmp` (Linux's temp directory) into the sandbox root.
 */
export function fakeSystemPath(): string {
  const base = fileURLToPath(new URL("../node_modules/.cache", import.meta.url));
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "device-e2b-sys-"));
  const shim = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  shim(
    "runuser",
    'while [ $# -gt 0 ]; do case "$1" in -u|-g) shift 2 ;; --) shift; break ;; -*) shift ;; *) break ;; esac; done\nexec "$@"',
  );
  shim(
    "setsid",
    'while [ $# -gt 0 ]; do case "$1" in -w|-f|-c|--wait|--fork|--ctty) shift ;; *) break ;; esac; done\nexec "$@"',
  );
  // One test process at a time drives the fixture system root (macOS has no flock).
  shim("flock", "exit 0");
  // A fixture file has a capability when a sidecar "<file>.cap" exists; visudo fails when its
  // file's directory holds ".visudo-fail".
  shim("getcap", 'for f in "$@"; do [ ! -e "$f.cap" ] || echo "$f cap_setuid=ep"; done');
  shim("visudo", 'for a in "$@"; do f=$a; done; [ ! -e "$(dirname "$f")/.visudo-fail" ]');
  // The fake runs in the developer's login. Its VM has no service user to stop.
  shim(
    "pkill",
    'if [ "$1" = "-KILL" ] && [ "$2" = "-u" ]; then exit 0; fi\nexec /usr/bin/pkill "$@"',
  );
  const timeout = execFileSync("/bin/sh", ["-c", "command -v gtimeout || command -v timeout"], {
    encoding: "utf8",
  }).trim();
  symlinkSync(timeout, join(dir, "timeout"));
  return `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
}

/**
 * A system root for the VM hardening in the fake E2B tests (`E2BSandboxTestOptions.hardening`),
 * in the state E2B's template build leaves: root and `user` with empty passwords, `user` in
 * `sudo` with a NOPASSWD rule, and PAM's `nullok`. The developer owns it, so it is the trusted
 * owner. The shims' directory (see {@link fakeSystemPath}) holds it too.
 */
export function fakeHardening(): { root: string; uid: number } {
  const base = fileURLToPath(new URL("../node_modules/.cache", import.meta.url));
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "device-e2b-root-"));
  for (const d of [
    "etc/sudoers.d",
    "etc/pam.d",
    "run",
    "usr/bin",
    "proc/self",
    "proc/sys/kernel/random",
  ]) {
    mkdirSync(join(root, d), { recursive: true });
  }
  const put = (path: string, text: string) => writeFileSync(join(root, path), text);
  put("etc/passwd", STOCK_PASSWD);
  put("etc/shadow", "root::20000:0:99999:7:::\nsandbox:!:20000::::::\nuser::20000::::::\n");
  put("etc/group", "root:x:0:\nsudo:x:27:user\nsandbox:x:1000:\nuser:x:1101:\n");
  put("etc/gshadow", "root:*::\nsudo:*::user\nsandbox:!::\nuser:!::\n");
  put(
    "etc/sudoers",
    "root\tALL=(ALL:ALL) ALL\n%sudo\tALL=(ALL:ALL) ALL\n@includedir /etc/sudoers.d\nuser ALL=(ALL:ALL) NOPASSWD: ALL\n",
  );
  put("etc/sudoers.d/README", "# Files in this directory are read by sudo.\n");
  put("etc/pam.d/common-auth", "auth\t[success=1 default=ignore]\tpam_unix.so nullok\n");
  put("etc/pam.d/su", STOCK_PAM_SU);
  put(
    "etc/pam.d/sudo",
    "session required pam_limits.so\n@include common-auth\n@include common-account\n",
  );
  put("proc/self/mountinfo", "22 1 254:1 / / rw,relatime shared:1 - ext4 /dev/root rw\n");
  put("proc/sys/kernel/random/boot_id", "ff427870-6553-477e-8d7d-72473fc87703\n");
  return { root, uid: process.getuid?.() ?? 0 };
}

/** The `/etc/passwd` of the image with E2B's `user` added. */
export const STOCK_PASSWD =
  "root:x:0:0:root:/root:/bin/bash\nsandbox:x:1000:1000::/workspace:/bin/bash\nuser:x:1101:1101::/home/user:/bin/bash\n";

/** Debian's `/etc/pam.d/su` auth stack: root passes, everyone else goes through common-auth. */
export const STOCK_PAM_SU =
  "auth sufficient pam_rootok.so\nsession required pam_env.so readenv=1\n@include common-auth\n@include common-account\n";
