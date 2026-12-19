import { randomUUID } from "node:crypto";
import {
  CLOCK_SKEW_MS,
  classifyAddress,
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  DEVICE_BACKGROUND_TAIL_MIN_BYTES,
  type DeviceProvider,
  DeviceReplacementRequiredError,
  type DeviceReport,
  DeviceRequestNotSentError,
  type DeviceServiceStatus,
  deviceExecTagTime,
  type ExecRequest,
  type ExecResult,
  type ExtensionContext,
  type ExtensionNet,
  FileSystemGoneError,
  type Logger,
  type OperationRules,
  parseExecRequest,
  SANDBOX_TAG_RE,
  SandboxGoneError,
  type SandboxHandle,
  type SandboxLimits,
  SandboxScopeDeniedError,
  validateAllowHost,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import {
  ALL_TRAFFIC,
  abortReason,
  createE2BApi,
  E2BHttpError,
  ENVD_PORT,
  type EnvdTarget,
  envdCloseStdin,
  envdKill,
  envdSendInput,
  envdStart,
  envdUpload,
  isE2BNotFound,
  isStatus,
  type NetworkUpdate,
  OPEN_PUBLIC_DENIED,
  type StartRequest,
  updateNetwork,
} from "./e2b-api.js";
import {
  CLEANUP_TIMEOUT_MS,
  commandHistory,
  MissingBindingError,
  NetworkBusyError,
} from "./history.js";
import {
  checkListPath,
  finishList,
  finishScan,
  LIST_MAX_OUTPUT_BYTES,
  LIST_PATH,
  LIST_SCRIPT,
  LIST_TIMEOUT_SECONDS,
  listLimit,
} from "./listing.js";
import {
  BACKGROUND_DIR,
  backgroundScript,
  execStatus,
  parseKilled,
  parseLaunchAnswer,
  parseStatusAnswer,
  parseTailAnswer,
  UUID_RE,
} from "./operations.js";
import {
  DOWNLOADS_DIR_SCRIPT,
  isFilesNeeded,
  managerArgv,
  managerRequest,
  parseManagerReply,
  relayArgv,
  relayRequest,
  relayStream,
  SERVICE_DOWNLOADS_DIR,
  SERVICE_RUN_ROOT,
  SERVICE_STATE_ROOT,
  SERVICE_UID,
  SERVICE_USER,
  serviceStateDir,
} from "./services.js";

/** 部署配置（见 index.ts 的 DeploymentConfig）。 */
export interface E2BSandboxConfig {
  apiKey: string;
  /** 控制面 API 地址；不填为 `https://api.<domain>`。 */
  apiUrl?: string | undefined;
  /** 沙箱域名（API 返回了沙箱自己的域名时以返回的为准）。 */
  domain: string;
  /**
   * Template name or id. Unset: the template `templateAlias(defaultImage)`, built on first use
   * from {@link E2BSandboxConfig.defaultImage}.
   */
  template?: string | undefined;
  /**
   * The image the template is built from when `template` is unset: the plugin setup passes
   * {@link publishedImage} of the plugin's own version.
   */
  defaultImage: string;
  /** 沙箱超时（秒）：到点 E2B 自动暂停。 */
  timeoutSeconds: number;
  /** E2B 支持按域名的出站白名单；false 时 allowlist 退化为 none 并打告警。 */
  domainAllowlist: boolean;
  /**
   * The plugin version (the extension manifest's), the first part of the device report's
   * revision; unset in tests that build the provider directly.
   */
  version?: string | undefined;
}

/**
 * **仅测试**的选项：只有直接调用 {@link createE2BSandbox} 的代码能传，插件的部署配置设不了（index.ts 的
 * 部署配置 schema 是 strict）。
 */
export interface E2BSandboxTestOptions {
  /** Sees the size of every request written to the service manager's stdin (R27 tests). */
  onServiceManagerStdin?: (name: string, bytes: number) => void;
  /**
   * The background records directory instead of {@link BACKGROUND_DIR} (the fake E2B runs commands
   * on the test machine, where `/var/lib` is not writable).
   */
  backgroundDir?: string;
  /** envd 地址改为这个（假 E2B 按 `E2b-Sandbox-Id` 请求头路由），不按沙箱 id 与域名拼。 */
  envdUrl?: string;
  /**
   * Where the VM hardening reads and edits the account, sudoers and PAM files, and who owns its
   * trusted directories, instead of `/` and root (the fake E2B runs commands on the test machine
   * as the developer).
   */
  hardening?: { root: string; uid: number };
  /** How long a call waits for another call's network update instead of {@link NETWORK_BUSY_WAIT_MS}. */
  networkBusyWaitMs?: number;
  /**
   * The PATH `list` / `scan` run with instead of the system directories (the fake E2B runs
   * commands on the test machine, where python3 and timeout may live elsewhere).
   */
  listPath?: string;
  /**
   * The PATH the provider's own scripts and the exec wrapper's lookups use instead of
   * {@link SYSTEM_PATH} (the fake E2B runs commands on the test machine, through shims).
   */
  systemPath?: string;
}

/**
 * The metadata key carrying the name (`createFileSystem`'s `cap-device-<deviceId>`, or a
 * sandbox@1 sandbox's `cap-<conversationId>`); sandboxes are listed and cleaned up by it.
 */
export const METADATA_NAME = "capybara-sandbox-name";

/**
 * The sandbox image published with `version`: the images are tagged with device-docker's version
 * (environments spec §5.4), and device-docker and device-e2b are one changesets `fixed` group,
 * so this plugin's own version is that tag.
 */
export function publishedImage(version: string): string {
  return `ghcr.io/capybara-hq/capybara-sandbox:${version}`;
}

/**
 * The alias of the template built from `image`: `capybara-sandbox-<tag>` with each character
 * outside `[a-z0-9-]` replaced by `-` (`0.1.0-rc.3` → `capybara-sandbox-0-1-0-rc-3`), so a new tag
 * builds a new template.
 */
export function templateAlias(image: string): string {
  const name = image.slice(image.lastIndexOf("/") + 1);
  const colon = name.lastIndexOf(":");
  const tag = colon >= 0 ? name.slice(colon + 1) : "latest";
  return `capybara-sandbox-${tag.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
}

/** CPU and memory of the built template (E2B fixes them per template): the kernel's defaults. */
const TEMPLATE_CPU_COUNT = 1;
const TEMPLATE_MEMORY_MB = 2048;
/** How often a template build's status is polled, and how long a build may take (ms). */
const TEMPLATE_POLL_MS = 1000;
const TEMPLATE_BUILD_TIMEOUT_MS = 30 * 60_000;

/** 沙箱用户（镜像里的 sandbox，uid 1000）。 */
const SANDBOX_USER = "sandbox";
const ROOT_USER = "root";
/** root 专用的中转目录（镜像里 /opt/capybara 归 root、0700，沙箱用户进不去）。 */
const UPLOAD_DIR = "/opt/capybara/upload";
/** E2B 沙箱最长超时（秒）：Pro 套餐连续运行上限 24 小时。 */
const MAX_TIMEOUT_SECONDS = 86_400;
/** 长命令：沙箱超时至少推到命令超时之后这么多秒。 */
const TIMEOUT_MARGIN_SECONDS = 120;
/**
 * Prepares isolated device services on a VM, as root (`$1` the state root, `$2` the run root):
 * makes the service user when the template predates it (its uid must be free), ends the services
 * the sandbox user ran before isolation, then makes both roots directories of that user, 0700. A state root that is not that user's directory (the sandbox
 * user's from before isolation, or anything planted) is removed first; `rm -rf` never follows a
 * link.
 */
/**
 * The text of a refused private address (design §6.5): E2B's private ranges are its own
 * infrastructure.
 */
export const PRIVATE_ADDRESS_REFUSAL =
  "Private addresses on this device belong to its hosting provider's infrastructure and are not reachable.";

const SERVICE_SETUP_SCRIPT = `set -e
if ! id -u ${SERVICE_USER} >/dev/null 2>&1; then
  if getent passwd ${SERVICE_UID} >/dev/null || getent group ${SERVICE_UID} >/dev/null; then
    echo "uid or gid ${SERVICE_UID} is taken by another account" >&2; exit 5
  fi
  groupadd --gid ${SERVICE_UID} ${SERVICE_USER}
  useradd --uid ${SERVICE_UID} --gid ${SERVICE_UID} --home-dir "$1" --no-create-home --shell /usr/sbin/nologin ${SERVICE_USER}
fi
[ "$(id -u ${SERVICE_USER})" = ${SERVICE_UID} ] || { echo "${SERVICE_USER} is not uid ${SERVICE_UID}" >&2; exit 5; }
umask 022
mkdir -p -- "$(dirname -- "$1")"
# a state root from before isolation (the sandbox user's): end the services and relays the sandbox
# user ran from it first; on a migrated VM nothing is killed
if [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u -- "$1")" != ${SERVICE_UID} ]; then
  pkill -9 -u 1000 -f '[/]var/lib/capybara/svc/|[/]tmp/[.]capybara-svc/' >/dev/null 2>&1 || true
fi
for d in "$1" "$2"; do
  if [ -L "$d" ] || { [ -e "$d" ] && { [ ! -d "$d" ] || [ "$(stat -c %u -- "$d")" != ${SERVICE_UID} ]; }; }; then
    rm -rf -- "$d"
  fi
  [ -d "$d" ] || mkdir -m 0700 -- "$d"
  chown ${SERVICE_UID}:${SERVICE_UID} -- "$d"
  chmod 0700 -- "$d"
done`;

/**
 * The setuid and setgid files a VM may have: the image's (Debian) and the ones E2B's template
 * build adds (`sudo`, `fusermount3`, `mount.nfs`). Anything else fails the hardening check.
 */
// capybara:allow-module-state a read-only list of path constants, never mutated
const SETID_ALLOWLIST = [
  "/usr/bin/chage",
  "/usr/bin/chfn",
  "/usr/bin/chsh",
  "/usr/bin/expiry",
  "/usr/bin/fusermount3",
  "/usr/bin/gpasswd",
  "/usr/bin/mount",
  "/usr/bin/newgrp",
  "/usr/bin/passwd",
  "/usr/bin/ssh-agent",
  "/usr/bin/su",
  "/usr/bin/sudo",
  "/usr/bin/umount",
  "/usr/lib/openssh/ssh-keysign",
  "/usr/sbin/mount.nfs",
  "/usr/sbin/unix_chkpwd",
];

/**
 * Hardens a VM as root, then verifies the result (`$1` the system root, empty on a VM; `$2` the
 * uid that owns trusted directories, 0 on a VM). It runs before every sandbox-user command on
 * every connect, because E2B's template build ends with a stage of its own, after the image's
 * steps. That stage adds the account `user` (empty password, group `sudo`) with
 * `user ALL=(ALL:ALL) NOPASSWD: ALL`, and the image's root and PAM's `nullok` leave empty
 * passwords usable. The sandbox user could otherwise run `su user`, then `sudo`, and become root.
 *
 * On the first run of a boot (no marker with this boot's id in `/run`), any process of a login
 * account (uid 1000 or more) refuses the VM with exit 4: something ran as a user before the
 * hardening. The caller then cold-restarts the VM once and hardens the new boot.
 *
 * The script locks every account with an empty password, root included. It locks `user` and
 * gives it no shell, and empties the groups `sudo`, `admin` and `wheel`. It deletes every
 * `NOPASSWD` and `!authenticate` line in sudoers (refusing such a line inside a rule continued
 * with a backslash), and every `nullok` in PAM. Then it checks all of that, plus:
 * - no second uid 0;
 * - the sandbox and service users in no supplementary group, each with its own primary group;
 * - sudoers including only `/etc/sudoers.d`, and `visudo -c` passing when visudo exists;
 * - no `pam_permit` as sufficient, no `pam_wheel trust` and no `pam_rootok` without the normal
 *   stack after it, in the auth stacks of su and sudo;
 * - Yama's ptrace_scope at least 1 where Yama exists (raised when writable; E2B's kernel has
 *   none, and a process that must not be traced sets PR_SET_DUMPABLE 0);
 * - no setuid or setgid file outside {@link SETID_ALLOWLIST}, and no file with a capability, on
 *   every mount that is neither `nosuid` nor a kernel pseudo file system (`/proc/self/mountinfo`).
 *
 * The scans skip directories that are not root's, or that anyone may write: only root can make a
 * root-owned setuid or capability file there. Files are rewritten in place, so they keep their
 * owner and mode, and only when they change. A lock serialises concurrent connects. Any other
 * failure exits 3; the caller then refuses the VM.
 */
export const HARDEN_SCRIPT = `set -eu
R=$1 TRUST=$2
fail() { echo "device-e2b: VM hardening failed: $*" >&2; exit 3; }
[ -d "$R/run" ] || fail "no /run"
exec 9>"$R/run/capybara-harden.lock"
flock 9 || fail "cannot lock"
tmp=$(mktemp "$R/run/.capybara-harden.XXXXXX") || fail "cannot make a temporary file"
mounts=$tmp.m setid=$tmp.s files=$tmp.f caps=$tmp.c
trap 'rm -f "$tmp" "$mounts" "$setid" "$files" "$caps"' EXIT
boot=$(cat "$R/proc/sys/kernel/random/boot_id") || fail "no boot id"
if [ "$(cat "$R/run/capybara-hardened" 2>/dev/null || true)" != "$boot" ]; then
  for s in "$R"/proc/[0-9]*/status; do
    [ -f "$s" ] || continue
    u=$(awk '$1 == "Uid:" { print $2 }' "$s" 2>/dev/null) || continue
    if [ -n "$u" ] && [ "$u" -ge 1000 ]; then
      echo "device-e2b: VM hardening failed: a process of uid $u ran before the hardening" >&2
      exit 4
    fi
  done
fi
edit() {
  f=$1; shift
  awk "$@" "$f" > "$tmp" || fail "cannot read $f"
  cmp -s "$tmp" "$f" || cat "$tmp" > "$f" || fail "cannot write $f"
}
P=$R/etc/passwd S=$R/etc/shadow G=$R/etc/group GS=$R/etc/gshadow
for f in "$P" "$S" "$G"; do [ -f "$f" ] || fail "missing $f"; done
ADM='$1 == "sudo" || $1 == "admin" || $1 == "wheel"'
OWN='$1 == "${SANDBOX_USER}" || $1 == "${SERVICE_USER}"'
MEMBER='m[i] == "${SANDBOX_USER}" || m[i] == "${SERVICE_USER}"'
NOPW='/NOPASSWD|!authenticate/'
edit "$P" -F: -v OFS=: '$2 == "" { $2 = "x" } $1 == "user" { $7 = "/usr/sbin/nologin" } { print }'
edit "$S" -F: -v OFS=: '$2 == "" || ($1 == "user" && $2 !~ /^[!*]/) { $2 = "!" $2 } { print }'
edit "$G" -F: -v OFS=: "($ADM) && \\$4 != \\"\\" { \\$4 = \\"\\" } { print }"
[ ! -f "$GS" ] || edit "$GS" -F: -v OFS=: "($ADM) && (\\$3 != \\"\\" || \\$4 != \\"\\") { \\$3 = \\"\\"; \\$4 = \\"\\" } { print }"
for f in "$R/etc/sudoers" "$R"/etc/sudoers.d/*; do
  [ -f "$f" ] || continue
  awk "$NOPW && (c || /\\\\\\\\$/) { bad = 1 } { c = (\\$0 ~ /\\\\\\\\$/) } END { exit bad }" "$f" ||
    fail "$f has a passwordless rule continued over lines"
  edit "$f" "!$NOPW"
done
for f in "$R"/etc/pam.d/* "$R/etc/pam.conf"; do
  [ ! -f "$f" ] || edit "$f" '/nullok/ { for (i = 1; i <= NF; i++) if ($i == "nullok" || $i == "nullok_secure") $i = "" } { print }'
done
awk -F: '$2 == "" { exit 1 }' "$P" "$S" || fail "an account has an empty password"
awk -F: '$3 == 0 && $1 != "root" { exit 1 }' "$P" || fail "an account other than root has uid 0"
awk -F: '$1 == "user" && $7 != "/usr/sbin/nologin" { exit 1 }' "$P" || fail "user has a shell"
awk -F: '$1 == "user" && $2 !~ /^[!*]/ { exit 1 }' "$S" || fail "user is not locked"
awk -F: "NR == FNR { if ($ADM) { if (\\$4 != \\"\\") bad = 1; g[\\$3] = 1 }; next } (\\$4 in g) && \\$1 != \\"root\\" { bad = 1 } END { exit bad }" "$G" "$P" ||
  fail "an account is in an admin group"
[ ! -f "$GS" ] || awk -F: "($ADM) && (\\$3 != \\"\\" || \\$4 != \\"\\") { bad = 1 } END { exit bad }" "$GS" ||
  fail "an account is in an admin group"
awk -F: "{ n = split(\\$4, m, \\",\\"); for (i = 1; i <= n; i++) if ($MEMBER) bad = 1 } END { exit bad }" "$G" ||
  fail "the sandbox or service user is in a supplementary group"
[ ! -f "$GS" ] || awk -F: "{ n = split(\\$3 \\",\\" \\$4, m, \\",\\"); for (i = 1; i <= n; i++) if ($MEMBER) bad = 1 } END { exit bad }" "$GS" ||
  fail "the sandbox or service user is in a supplementary group"
awk -F: "NR == FNR { name[\\$3] = \\$1; next } ($OWN) && name[\\$4] != \\$1 { bad = 1 } END { exit bad }" "$G" "$P" ||
  fail "the sandbox or service user has another account's primary group"
for f in "$R/etc/sudoers" "$R"/etc/sudoers.d/*; do
  [ ! -f "$f" ] || awk "$NOPW { bad = 1 }
    /^[[:space:]]*[@#]include/ { if (!(\\$1 ~ /^[@#]includedir\\$/ && \\$2 == \\"/etc/sudoers.d\\" && NF == 2)) bad = 1 }
    END { exit bad }" "$f" || fail "$f grants root without a password, or includes another file"
done
if [ -f "$R/etc/sudoers" ] && command -v visudo >/dev/null 2>&1; then
  visudo -cq -f "$R/etc/sudoers" >/dev/null 2>&1 || fail "visudo rejects $R/etc/sudoers"
fi
for f in "$R"/etc/pam.d/* "$R/etc/pam.conf"; do
  [ ! -f "$f" ] || awk '{ for (i = 1; i <= NF; i++) if ($i == "nullok" || $i == "nullok_secure") bad = 1 } END { exit bad }' "$f" ||
    fail "$f accepts empty passwords"
done
for f in su su-l sudo sudo-i common-auth; do
  [ ! -f "$R/etc/pam.d/$f" ] || awk '
    $1 == "auth" && /pam_permit[.]so/ && ($2 == "sufficient" || $2 ~ /success=done/) { bad = 1 }
    $1 == "auth" && /pam_wheel[.]so/ && /[[:space:]]trust([[:space:]]|$)/ { bad = 1 }
    $1 == "auth" && /pam_rootok[.]so/ { rootok = 1; next }
    rootok && (($1 == "@include" && $2 == "common-auth") || ($1 == "auth" && /pam_unix[.]so/)) { stack = 1 }
    END { if (rootok && !stack) bad = 1; exit bad }' "$R/etc/pam.d/$f" ||
    fail "/etc/pam.d/$f lets an account in without its password"
done
Y=$R/proc/sys/kernel/yama/ptrace_scope
if [ -e "$Y" ]; then
  v=$(cat "$Y") || fail "cannot read ptrace_scope"
  if [ "$v" -lt 1 ]; then
    echo 1 2>/dev/null > "$Y" || true
    v=$(cat "$Y") || fail "cannot read ptrace_scope"
    [ "$v" -ge 1 ] || fail "ptrace_scope is $v and cannot be raised"
  fi
fi
[ -f "$R/proc/self/mountinfo" ] || fail "no mountinfo"
awk '{ for (i = 7; i < NF; i++) if ($i == "-") { print $5, $6, $(i + 1); break } }' "$R/proc/self/mountinfo" > "$mounts" ||
  fail "cannot read mountinfo"
: > "$setid"; : > "$files"
while read -r mp opts fstype; do
  case "$fstype" in
    proc|sysfs|devtmpfs|cgroup|cgroup2|mqueue|autofs|binfmt_misc|rpc_pipefs|securityfs|debugfs|tracefs|bpf|pstore|fusectl|devpts|configfs|efivarfs) continue ;;
  esac
  case ",$opts," in *,nosuid,*) continue ;; esac
  case "$mp" in *\\\\*) fail "a mount point with an escaped name: $mp" ;; esac
  if [ "$mp" = / ]; then d=\${R:-/}; else d=$R$mp; fi
  find "$d" -xdev \\( -type d \\( ! -uid "$TRUST" -o -perm -0002 \\) -prune \\) -o -type f \\( -perm -4000 -o -perm -2000 \\) -print >> "$setid" ||
    fail "cannot scan $mp for setuid files"
  find "$d" -xdev \\( -type d \\( ! -uid "$TRUST" -o -perm -0002 \\) -prune \\) -o -type f -print0 >> "$files" ||
    fail "cannot scan $mp for file capabilities"
done < "$mounts"
while IFS= read -r f; do
  case " ${SETID_ALLOWLIST.join(" ")} " in
    *" \${f#"$R"} "*) ;;
    *) fail "unexpected setuid or setgid file \${f#"$R"}" ;;
  esac
done < "$setid"
if command -v getcap >/dev/null 2>&1; then
  xargs -0 getcap < "$files" > "$caps" 2>/dev/null || fail "cannot read file capabilities"
else
  python3 -c '
import errno, os, sys
for p in sys.stdin.buffer.read().split(bytes(1)):
    if p:
        try:
            os.getxattr(p, "security.capability", follow_symlinks=False)
            print(p.decode(errors="replace"))
        except OSError as e:
            if e.errno not in (errno.ENODATA, errno.ENOENT):
                raise
' < "$files" > "$caps" || fail "cannot read file capabilities"
fi
if [ -s "$caps" ]; then fail "a file has capabilities: $(head -n 1 "$caps")"; fi
echo "$boot" > "$R/run/capybara-hardened"
echo hardened`;

/** {@link HARDEN_SCRIPT}'s exit status when a login account's process ran before it. */
const STALE_PROCESS_EXIT = 4;
/** The manager answered a digest-only start with "send the files" (R27). */
const FILES_NEEDED = "files-needed" as const;
/** The service manager's time limit: writing the files, then up to 30 s until the service listens. */
const SERVICE_MANAGER_TIMEOUT_MS = 90_000;
/**
 * The sandbox timeout a device stream asks for when it opens (the E2B backstop that pauses an
 * unattended VM): a live view keeps the VM up at least this long; the kernel's idle suspension
 * still pauses it once nobody uses the device.
 */
const STREAM_TIMEOUT_SECONDS = 3600;
/** How long a relay closed before envd named it is waited for, to kill it by pid. */
const RELAY_PID_WAIT_MS = 15_000;
/** 中止 / 超时杀掉命令后，最多再等输出流结束这么久（毫秒），之后直接断开。 */
const KILL_GRACE_MS = 3000;
/** 读文件时额外留给 stderr 的字节。 */
const STDERR_ROOM = 64 * 1024;
/** 文件操作脚本的超时（毫秒）。 */
const FILE_OP_TIMEOUT_MS = 120_000;
/** Retries of a connect answered 409 (another caller's resume in flight) and the wait between. */
const CONNECT_CONFLICT_RETRIES = 5;
const CONNECT_CONFLICT_WAIT_MS = 500;
/**
 * How long a call waits for another call's network update on the same VM to settle, and how
 * often it looks again. A lost PUT reply keeps the writer, so the wait is bounded.
 */
const NETWORK_BUSY_WAIT_MS = 5_000;
const NETWORK_BUSY_POLL_MS = 100;
/** 列出同名沙箱时每页条数。 */
const LIST_LIMIT = 100;

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 小写主机名（部署配置的 domain 与 API 返回的沙箱 domain 都按它校验）。 */
export const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
/** E2B 沙箱 id（拼进 envd 主机名与 API 路径前先校验）。 */
const SANDBOX_ID_RE = /^[a-zA-Z0-9-]{1,128}$/;
/** E2B template and build ids (checked before they go into an API path). */
const TEMPLATE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * 沙箱里的硬时限比 `timeoutMs` 多出的秒数：正常情况下插件这边先按 `timeoutMs` 杀掉命令；内核副本崩溃
 * （插件这边的计时随之消失；断开 envd 的流不结束进程，暂停再恢复也保留内存里的进程）时由沙箱里的 `timeout` 兜底。
 */
export const IN_SANDBOX_GRACE_SECONDS = 5;

/**
 * 命令包装：在新会话里跑（setsid），先把会话 id 写到 `<ctl>.pid`，再看有没有 `<ctl>.kill`（杀的请求先到）；
 * 中止时按会话杀掉命令派生的全部进程。命令经 `timeout -s KILL` 运行：到沙箱里的时限即杀掉它所在的进程组。
 * After a timeout (124 or 137) the wrapper also kills what is left of its session: uutils `timeout`
 * (Ubuntu 26.04's default coreutils) kills only its child, not the child's process group (#7).
 * `$0` is the marker, `$1` the control path, `$2` the command, `$3` the in-sandbox time limit (seconds), `$4` the system
 * PATH and `$5` the records directory.
 */
/**
 * The environment variable every exec command carries (value: its control file path). A process
 * that leaves the command's session (`setsid`, a daemon) keeps it, so the kill scripts find such a
 * process by its environment in `/proc` (#escaped). Real envd ends a command's output stream when
 * the command itself exits, even while an escaped child still holds the output, so the stream
 * cannot tell us a kill missed something. Only a process that clears its own environment escapes
 * this as well.
 */
export const EXEC_MARKER = "CAPYBARA_EXEC";

/**
 * Shell function `m F|E <pattern>`: the pids (other than this shell) whose environment has an
 * entry matching the pattern as a whole line (`grep -F` / `grep -E`). Prints nothing without
 * `/proc` (only on test machines).
 */
const marked = (wrapperCleanup: boolean) =>
  'm() { for p in $(cd /proc 2>/dev/null && echo [0-9]*); do [ "$p" = "$$" ] && continue; ' +
  (wrapperCleanup
    ? 'if [ -n "$supervisor" ]; then [ "$p" = "$wrapper" ] && continue; [ "$p" = "$supervisor" ] && continue; ' +
      'if [ "$p" = "$launcher" ] && [ "$(cut -d " " -f22 "/proc/$p/stat" 2>/dev/null)" = "$birth" ]; then continue; fi; fi; '
    : "") +
  'tr "\\0" "\\n" < "/proc/$p/environ" 2>/dev/null | grep -q"x$1" -- "$2" && echo "$p"; done; }; ';

/**
 * Shell function `km F|E <pattern>`: SIGKILLs the marked processes, rescanning for children forked
 * meanwhile; exits the script with 1 when some are still there (the caller then reboots).
 */
const killMarked = (wrapperCleanup: boolean) =>
  `${marked(wrapperCleanup)}km() { for _ in 1 2 3; do l=$(m "$1" "$2"); [ -z "$l" ] && return 0; ` +
  'for p in $l; do kill -9 "$p" 2>/dev/null; done; sleep 0.05; done; ' +
  '[ -z "$(m "$1" "$2")" ] || exit 1; }; ';

const KILL_MARKED = killMarked(false);

/**
 * The PATH every provider-run script and lookup uses: root-owned system directories only. The
 * published image's PATH starts with `/workspace/.cache/npm-global/bin`, which the sandbox user
 * can write, so a sandboxed command could otherwise plant a `timeout`, `pgrep`, `cat`, ... there
 * that a later wrapper, kill script or root file write would run (#106). Only the user's own
 * command keeps the PATH envd gives it.
 */
export const SYSTEM_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * Starts the exec wrapper in a new session: `setsid` is looked up on `$1` (the system PATH) only,
 * then exec'd with the PATH envd gave the command restored. `$2`... are `setsid`'s arguments.
 */
const SETSID_LAUNCH =
  'u=$PATH; PATH=$1; shift; s=$(command -v setsid) || exit 127; PATH=$u; exec "$s" "$@"';

/**
 * The wrapper looks up `timeout` and its own tools on `$4` (the system PATH) only; the command
 * itself runs with the PATH the exec was given (#106). `$4` 是系统 PATH。
 */
const EXEC_WRAPPER =
  // `<tag>.ran` (in the records directory `$5`, on the VM's disk) stays after the command ends: the
  // record that this tag ran in this VM, which outlives a pause. The tag is the control path
  // without its directory and its trailing uuid.
  // The command's stderr moves to fd 3 and the wrapper's own goes to /dev/null: when a kill
  // reaches the command before the wrapper, the shell's job report ("Killed") must never land in
  // the command's output. The command runs as `( exec ... 2>&3 )`: dash applies a simple command's
  // redirections in the parent and reports the kill while they are still in effect, so the
  // redirection must happen only in the child that becomes `timeout`.
  'exec 3>&2 2>/dev/null; c=$1; u=$PATH; PATH=$4; echo $$ > "$c.pid"; ' +
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansions, not templates
  "g=${c##*/.capybara-exec-}; g=${g%-????????-????-????-????-????????????}; " +
  // (a subshell: a failed redirection of `:` would end this shell, and the directory may be missing)
  '( : > "$5/$g.ran" ) 2>/dev/null; ' +
  'if [ -e "$c.kill" ] || [ -e "$6/$g" ]; then exit 137; fi; ' +
  't=$(command -v timeout) || { rm -f "$c.pid"; exit 127; }; ' +
  // For background commands the wrapper has a private result socket on fd 0.
  // The command gets /dev/null as before and never inherits that socket.
  'PATH=$u; if [ -n "$7" ]; then ( exec "$t" -s KILL "$3" /bin/bash -c "$2" </dev/null 2>&3 3>&- ); s=$?; ' +
  'printf "%s" "$s" >&0; else ( exec "$t" -s KILL "$3" /bin/bash -c "$2" 2>&3 3>&- ); s=$?; fi; PATH=$4; ' +
  "if [ $s -eq 124 ] || [ $s -eq 137 ]; then " +
  'for p in $(pgrep -s $$); do [ "$p" = $$ ] || kill -9 "$p" 2>/dev/null; done; ' +
  // a fresh shell without the marker: /proc/<pid>/environ of this shell and of its forks keeps
  // the marker even after unset, so the scan would find (and kill) itself
  // A command can exit 124 or 137 on its own. Only this local sweep must leave
  // the wrapper, supervisor and launch handshake alive to record that exit. Targeted
  // stops and machine-wide cleanup continue to include both marked processes.
  `env -u ${EXEC_MARKER} /bin/sh -c 'wrapper=$1; supervisor=$2; launcher=$3; birth=$4; ${killMarked(true)}km F "$0"' "${EXEC_MARKER}=$c" "$$" "$7" "$8" "$9"; fi; ` +
  'rm -f "$c.pid"; exit $s';

/** `exec` 交给 envd 的 `setsid` 参数（导出供测试直接经 envd 启动，模拟「内核崩溃后无人看管」）。 */
export function execArgs(
  ctl: string,
  command: string,
  timeoutMs: number,
  systemPath: string = SYSTEM_PATH,
  recordsDir: string = BACKGROUND_DIR,
  stopDir = "/var/lib/capybara/stops",
): string[] {
  const seconds = Math.ceil(timeoutMs / 1000) + IN_SANDBOX_GRACE_SECONDS;
  return [
    "-w",
    "/bin/sh",
    "-c",
    EXEC_WRAPPER,
    "capybara-exec",
    ctl,
    command,
    String(seconds),
    systemPath,
    recordsDir,
    stopDir,
  ];
}

/**
 * The shell function `k <session leader>`: lists the leader's direct children first, kills the
 * leader's own process group (the wrapper) so it can neither report the kill as an ordinary exit
 * nor print a job report, then each child's process group (`timeout` is its own), then the
 * session (without `pkill -s`, on test machines only, the first two steps do it).
 */
const KILL_TREE =
  'k() { cs=$(pgrep -P "$1"); kill -9 -"$1" 2>/dev/null; ' +
  'for child in $cs; do kill -9 -"$child" 2>/dev/null; done; pkill -9 -s "$1" 2>/dev/null; }; ';

/**
 * Kills the running commands of the tags that are the script's arguments (`kill`), matching their
 * control files `/tmp/.capybara-exec-<tag>-<uuid>` with the UUID's exact shape, so a tag that is a
 * prefix of another never matches the other's commands; other commands keep running. Commands that
 * left their session are found by their environment marker. Prints the tags that were running
 * (one per line) and returns when the supervisors of the killed background commands have ended
 * (at most two seconds). Exits 1 when some marked process survives (the caller then reboots).
 * Tags are checked against `SANDBOX_TAG_RE` first.
 */
/**
 * Kills every command that was started through `exec` or `startBackground` whatever its tag,
 * foreground and background, the supervisors and what left their session included: the wrappers by
 * their command line, the rest by the environment marker (`CAPYBARA_EXEC`) every command carries. A
 * pid is never killed on the word of a record: only a process whose command line or environment
 * carries the marker is. Exits 1 when a marked process survives (the caller then reboots).
 */
const KILL_ALL_SCRIPT =
  `${KILL_TREE}${KILL_MARKED}` +
  'for q in $(pgrep -f -- "capybara-exec /tmp/[.]capybara-exec-"); do k "$q"; kill -9 "$q" 2>/dev/null; done; ' +
  `km E "${EXEC_MARKER}=/tmp/[.]capybara-exec-.*"; exit 0`;

export const killTagsScript = (recordsDir: string) =>
  `${KILL_TREE}${KILL_MARKED}u='${UUID_RE}'; ` +
  'for t in "$@"; do if pgrep -f -- "capybara-exec /tmp/[.]capybara-exec-$t-$u( |\\$)" >/dev/null; ' +
  'then echo "$t"; fi; done; ' +
  'for t in "$@"; do ' +
  'for q in $(pgrep -f -- "capybara-exec /tmp/[.]capybara-exec-$t-$u( |\\$)"); do ' +
  `k "$q"; kill -9 "$q" 2>/dev/null; done; km E "${EXEC_MARKER}=/tmp/[.]capybara-exec-$t-$u"; ` +
  "done; " +
  `for t in "$@"; do p=$(cat "${recordsDir}/run/$t.pid" 2>/dev/null); [ -n "$p" ] || continue; i=0; ` +
  'case "$p" in *[!0-9]*) continue;; esac; ' +
  'while [ -d "/proc/$p" ] && grep -aqF "def supervise(req," "/proc/$p/cmdline" 2>/dev/null && grep -aqF "$t" "/proc/$p/cmdline" 2>/dev/null && ! grep -q "^State:.Z" "/proc/$p/status" 2>/dev/null && [ $i -lt 40 ]; ' +
  "do sleep 0.05; i=$((i+1)); done; [ $i -lt 40 ] || exit 1; done; " +
  'for t in "$@"; do pgrep -f -- "capybara-exec /tmp/[.]capybara-exec-$t-$u( |\\$)" >/dev/null; s=$?; ' +
  '[ "$s" -eq 1 ] || { [ "$s" -eq 0 ] && exit 1; exit 2; }; done; exit 0';

/** The control file of one exec: carries the holder's tag when there is one. */
export function execControlPath(tag?: string): string {
  if (tag !== undefined && !SANDBOX_TAG_RE.test(tag)) throw new Error("invalid sandbox tag");
  return tag === undefined
    ? `/tmp/.capybara-exec-${randomUUID()}`
    : `/tmp/.capybara-exec-${tag}-${randomUUID()}`;
}

/**
 * 杀掉 ctl 对应的命令：先留 `.kill` 标记，等会话 id，按进程组与会话 SIGKILL；再按命令行兜底。
 * 找到了会话 id（命令确实已启动）才删 `.kill` 标记；没找到时留着，防止包装稍后才启动。
 */
const KILL_SCRIPT =
  `${KILL_TREE}${KILL_MARKED}c=$1; : > "$c.kill" 2>/dev/null; i=0; ` +
  'while [ ! -s "$c.pid" ] && [ $i -lt 20 ]; do sleep 0.05; i=$((i+1)); done; ' +
  'p=$(cat "$c.pid" 2>/dev/null); ' +
  'if [ -n "$p" ]; then k "$p"; rm -f "$c.kill"; fi; ' +
  'for q in $(pgrep -f -- "capybara-exec $c"); do ' +
  'k "$q"; kill -9 "$q" 2>/dev/null; done; ' +
  // processes that left the session; some still there → exit 1 → the caller reboots
  `km F "${EXEC_MARKER}=$c"; ` +
  'rm -f "$c.pid"; exit 0';

const READ_SCRIPT =
  'if [ ! -e "$1" ]; then exit 3; fi; if [ -d "$1" ]; then exit 4; fi; exec head -c "$2" -- "$1"';
/** GNU stat 取大小；没有 GNU stat 时（只在测试机上）退回 wc。 */
const STAT_SCRIPT =
  'if [ ! -e "$1" ]; then exit 3; fi; ' +
  's=$(stat -L -c %s -- "$1" 2>/dev/null) || s=$(($(wc -c < "$1"))); ' +
  'if [ -d "$1" ]; then echo "$s directory"; else echo "$s file"; fi';
/**
 * 普通路径的写入：以 root 运行，root 打开中转文件作 stdin，`runuser` 切到沙箱用户建父目录并写目标——
 * 权限与符号链接都按沙箱用户解析。`$1` 目标、`$2` 中转文件。中转文件无论成败都删掉。
 */
const USER_WRITE_SCRIPT =
  `s=1; runuser -u ${SANDBOX_USER} -- /bin/sh -c ` +
  `'set -e; mkdir -p -- "$(dirname -- "$1")"; cat > "$1"' capybara-write "$1" < "$2" && s=0; ` +
  'rm -f -- "$2"; exit $s';
/** `/skills` 的写入：以 root 写（/skills 归 root，沙箱用户只能读），文件 0644、目录 0755。 */
const SKILLS_WRITE_SCRIPT =
  'umask 022; s=1; mkdir -p -- "$(dirname -- "$1")" && cat -- "$2" > "$1" && chmod 0644 "$1" && s=0; ' +
  'rm -f -- "$2"; exit $s';

/**
 * Runs `LIST_SCRIPT` (`$2`, then its argv `$3`..`$5`) under the in-sandbox time limit `$1`; exit
 * 127 when the template has no python3 or no timeout (on the PATH the command is given).
 */
const LIST_WRAPPER =
  "command -v timeout >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1 || exit 127; " +
  'exec timeout -s KILL "$1" python3 -I -c "$2" "$3" "$4" "$5"';

const NO_PYTHON =
  "device-e2b: the sandbox template has no python3 or no timeout (looked up in /usr/local/bin, /usr/bin, /bin), which list and scan need; build the template from the published image or add them to your own";

// A timeout or gateway/server failure can race an upstream write still in flight.
// Only a definite refusal permits a later writer to take over.
const refusedWrite = (e: unknown) => isStatus(e, 400, 401, 403, 404, 409, 422, 429);

/** envd's "no such process" (Connect `not_found`): the process has exited already. */
const processGone = (e: unknown) =>
  e instanceof E2BHttpError && e.status === 404 && e.code === "not_found";

/** `ms` 毫秒后调用 `fn`（本次调用内的短暂等待；用 AbortSignal.timeout，不用进程级定时器 API）。 */
function after(ms: number, fn: () => void): { cancel(): void } {
  const t = AbortSignal.timeout(ms);
  t.addEventListener("abort", fn, { once: true });
  return { cancel: () => t.removeEventListener("abort", fn) };
}

/** Waits `ms` (within one call), rejecting with the signal's reason when it aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      timer.cancel();
      reject(signal.reason);
    };
    const timer = after(ms, () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** `p`, rejecting with the signal's reason as soon as `signal` aborts (`p` itself goes on). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/**
 * The root-independent path checks (absolute, no `..` or empty segments, no control characters):
 * which roots a file call may reach is the kernel's (the microVM is the boundary: a cloud
 * device's scope is the whole instance).
 */
function checkPath(p: string): void {
  const errors = validateSandboxPathShape(p);
  if (errors.length > 0)
    throw new Error(`invalid sandbox path ${JSON.stringify(p)}: ${errors.join("; ")}`);
}

interface RunOpts {
  user: string;
  cmd: string;
  args: string[];
  env?: Record<string, string>;
  /**
   * Keep the PATH envd gives the process (the user's command, and the operation agent that runs
   * one). Otherwise it gets `PATH=<system PATH>` unless `env` sets its own PATH.
   */
  envdPath?: true;
  cwd?: string;
  /** Written to the process's stdin once it started, then stdin is closed. */
  stdin?: Uint8Array;
  /** stdout + stderr 合计最多收集的字节。 */
  maxOutputBytes: number;
  timeoutMs?: number;
  signal: AbortSignal;
  /** 超时 / 中止时杀进程（不给则只断开连接）；返回杀进程脚本是否确实跑完。 */
  kill?: (pid: number | undefined) => Promise<boolean>;
  /** 最后手段：杀进程失败，或杀完宽限期过了流还没结束时调用（重启沙箱）。 */
  recover?: () => Promise<void>;
}

interface RunResult {
  /** envd delivered an end event or a verified cold reboot ended the process. */
  ended: boolean;
  killedBySignal?: boolean;
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
}

interface SandboxInfo {
  sandboxID: string;
  envdAccessToken?: string | null;
  domain?: string | null;
  /** `GET /sandboxes/{id}`: running | paused. */
  state?: string;
}

/**
 * What the plugin enforces for a call's public network: no network, an allowlist, or the internet with
 * the private, loopback, CGNAT and link-local ranges denied (`open-public`).
 */
type NetworkPolicy =
  | { kind: "none" }
  | { kind: "allowlist"; hosts: string[] }
  | { kind: "open-public" };

/**
 * The network a VM applies, from `GET /sandboxes/{id}` (pure; field names verified live
 * 2026-11-19): `allowInternetAccess: false` is no network, `network.allowOut` an allowlist, and
 * internet access with `network.denyOut` covering this version's {@link OPEN_PUBLIC_DENIED}
 * open-public. Anything else (internet on with a shorter deny list, or none) is unknown: it may
 * allow more than this provider's open-public.
 */
export function appliedNetworkOf(info: {
  allowInternetAccess?: boolean;
  network?: { allowOut?: string[]; denyOut?: string[]; [field: string]: unknown } | null;
}): AppliedNetwork | null {
  if (info.allowInternetAccess === false) return { mode: "none", allowHosts: [] };
  const allowOut = info.network?.allowOut ?? [];
  const denied = new Set(info.network?.denyOut ?? []);
  if (OPEN_PUBLIC_DENIED.every((cidr) => denied.has(cidr))) {
    if (allowOut.length > 0)
      return denied.has(ALL_TRAFFIC) ? { mode: "allowlist", allowHosts: [...allowOut] } : null;
    return { mode: "open-public", allowHosts: [] };
  }
  return null;
}

/** The network a VM applies, as {@link appliedNetworkOf} reads it. */
export interface AppliedNetwork {
  mode: "none" | "allowlist" | "open-public";
  allowHosts: string[];
}

/**
 * Whether the network a VM applies is the one `policy` asks for (pure): the same mode and, for an
 * allowlist, the same hosts. An unknown applied network (null) is never the same, so it is
 * replaced.
 */
export function sameNetwork(applied: AppliedNetwork | null, policy: NetworkPolicy): boolean {
  if (applied === null) return false;
  if (policy.kind === "none") return applied.mode === "none";
  if (policy.kind === "open-public") return applied.mode === "open-public";
  if (applied.mode !== "allowlist") return false;
  const want = new Set(policy.hosts);
  return applied.allowHosts.length === want.size && applied.allowHosts.every((h) => want.has(h));
}

/** The create-body fields of a network policy (`POST /v2/sandboxes`). */
function createNetworkOf(policy: NetworkPolicy): Record<string, unknown> {
  switch (policy.kind) {
    case "allowlist":
      return { network: { allowOut: policy.hosts, denyOut: [ALL_TRAFFIC, ...OPEN_PUBLIC_DENIED] } };
    case "open-public":
      return { allow_internet_access: true, network: { denyOut: [...OPEN_PUBLIC_DENIED] } };
    case "none":
      return { allow_internet_access: false };
  }
}

/** The body of `PUT /sandboxes/{id}/network` for a network policy (it replaces the whole config). */
function updateNetworkOf(policy: NetworkPolicy): NetworkUpdate {
  switch (policy.kind) {
    case "allowlist":
      return { allowOut: policy.hosts, denyOut: [ALL_TRAFFIC, ...OPEN_PUBLIC_DENIED] };
    case "open-public":
      return { allow_internet_access: true, denyOut: [...OPEN_PUBLIC_DENIED] };
    case "none":
      return { allow_internet_access: false };
  }
}

/** The `device-provider@2` provider on E2B (shared by the plugin setup and the tests). */
export function createE2BSandbox(
  cfg: E2BSandboxConfig,
  /** `signal`: the extension's lifetime (`ctx.signal`); a template build in flight stops with it. */
  deps: {
    fetch: ExtensionNet["fetch"];
    log: Logger;
    signal?: AbortSignal;
    db: () => ExtensionContext["db"];
  },
  test: E2BSandboxTestOptions = {},
): DeviceProvider {
  const api = createE2BApi(cfg.apiUrl ?? `https://api.${cfg.domain}`, cfg.apiKey, deps.fetch);
  const history = commandHistory(deps.db, cfg.apiUrl ?? `https://api.${cfg.domain}`);
  const stopDir = test.envdUrl ? "/tmp/.capybara-stops" : "/var/lib/capybara/stops";
  const enc = encodeURIComponent;
  const systemPath = test.systemPath ?? SYSTEM_PATH;
  const bgDir = test.backgroundDir ?? (test.envdUrl ? "/tmp/.capybara-bg" : BACKGROUND_DIR);
  const bgScript = backgroundScript(bgDir);
  const killScript = killTagsScript(bgDir);

  const checkId = (id: string) => {
    if (!SANDBOX_ID_RE.test(id)) throw new Error(`invalid E2B sandbox id: ${JSON.stringify(id)}`);
  };

  const targetOf = (info: SandboxInfo): EnvdTarget => {
    checkId(info.sandboxID);
    const domain = info.domain || cfg.domain;
    if (!HOSTNAME_RE.test(domain)) {
      throw new Error(
        `E2B returned an invalid sandbox domain: ${JSON.stringify(domain).slice(0, 100)}`,
      );
    }
    // An envd without an access token can be called by anyone: create asked for `secure`, so no
    // token means no connection (fail closed). It is reported as SandboxGoneError, so the kernel
    // tries a new instance once; `create` reconnects the same E2B sandbox and fails again, so the
    // device stays unusable until its files are reset (a new file system), never used
    // without a token.
    if (typeof info.envdAccessToken !== "string" || info.envdAccessToken === "") {
      throw new SandboxGoneError(
        `E2B returned no envd access token for sandbox ${info.sandboxID}; refusing to use an unauthenticated sandbox (reset the device's files to recreate it)`,
      );
    }
    return {
      url: test.envdUrl ?? `https://${ENVD_PORT}-${info.sandboxID}.${domain}`,
      sandboxId: info.sandboxID,
      accessToken: info.envdAccessToken,
      fetch: deps.fetch,
    };
  };

  /**
   * connect：运行中的沙箱把超时往后推（只延长不缩短），暂停的沙箱恢复；返回 envd 连接信息。
   * 不存在（被删、过期）→ SandboxGoneError；其余失败（401、5xx、网络）→ 普通错误。
   */
  const attach = async (id: string, signal: AbortSignal, minSeconds = 0): Promise<EnvdTarget> => {
    signal.throwIfAborted();
    checkId(id);
    await requireActive(id, signal);
    const timeout = Math.min(MAX_TIMEOUT_SECONDS, Math.max(cfg.timeoutSeconds, minSeconds));
    for (let i = 0; ; i++) {
      try {
        const r = await api.json<SandboxInfo>("POST", `/v2/sandboxes/${enc(id)}/connect`, {
          body: { timeout },
          signal,
        });
        const target = targetOf({ ...r.data, sandboxID: r.data?.sandboxID ?? id });
        if (target.sandboxId !== id) throw new Error("E2B connected a different sandbox.");
        await harden(target, signal);
        await drainStops(target, signal);
        return target;
      } catch (e) {
        if (isE2BNotFound(e)) {
          throw new SandboxGoneError(`E2B sandbox ${id} no longer exists`, { cause: e });
        }
        // concurrent auto-starts (parallel sub-agents): a connect that conflicts with another
        // caller's resume in flight is retried briefly (live-only assumption, see test/live)
        if (!isStatus(e, 409) || i >= CONNECT_CONFLICT_RETRIES) throw e;
        await sleep(CONNECT_CONFLICT_WAIT_MS, signal);
      }
    }
  };

  /** The ids of the sandboxes made under `name` (metadata {@link METADATA_NAME}) in `state`. */
  const idsByName = async (
    name: string,
    state: "running" | "running,paused",
    signal: AbortSignal,
  ): Promise<string[]> => {
    signal.throwIfAborted();
    const ids: string[] = [];
    let nextToken: string | undefined;
    do {
      const r = await api.json<{ sandboxID: string; metadata?: Record<string, string> }[]>(
        "GET",
        "/v2/sandboxes",
        {
          query: {
            metadata: new URLSearchParams({ [enc(METADATA_NAME)]: enc(name) }).toString(),
            state,
            limit: String(LIST_LIMIT),
            nextToken,
          },
          signal,
        },
      );
      for (const s of r.data ?? []) {
        // the server filtered by metadata already; check again, never touch another sandbox
        if (s.metadata?.[METADATA_NAME] === name) ids.push(s.sandboxID);
      }
      nextToken = r.headers.get("x-next-token") || undefined;
    } while (nextToken);
    return ids;
  };

  const kill = async (id: string, signal: AbortSignal, name?: string) => {
    checkId(id);
    const binding = await history.get(id);
    if (binding?.lifecycle !== "active" || (name && binding.device_name !== name)) {
      try {
        await sandboxInfo(id, signal);
      } catch (e) {
        if (e instanceof SandboxGoneError && isE2BNotFound(e.cause)) return;
        throw e;
      }
      throw new Error("Refusing to delete an E2B file system without a matching active binding.");
    }
    try {
      await api.json("DELETE", `/sandboxes/${enc(id)}`, { signal });
    } catch (e) {
      if (!isE2BNotFound(e)) throw e;
    }
    await history.remove(id);
  };

  /**
   * Closes the network of a running sandbox before it is paused (best effort: a failure is logged
   * and the pause goes on, since the sandbox must not stay running; the rules of the next call
   * narrow whatever it resumes with). Nothing to do for a closed, paused or missing one.
   */
  const closeNetwork = async (id: string, signal: AbortSignal) => {
    try {
      const order = await history.order(id, JSON.stringify({ kind: "none" }));
      const applied = appliedNetworkOf(await sandboxInfo(id, signal));
      if (applied?.mode === "none") return history.checkOrder(id, order, false);
      await history.checkOrder(id, order, true);
      try {
        await updateNetwork(api, id, updateNetworkOf({ kind: "none" }), signal);
      } catch (e) {
        if (refusedWrite(e)) await history.settle(id, order.ticket);
        throw e;
      }
      await history.settle(id, order.ticket);
    } catch (e) {
      if (signal.aborted) throw e;
      if (e instanceof SandboxGoneError || isE2BNotFound(e)) return;
      deps.log.warn("device-e2b: could not close the network before pausing", {
        sandboxId: id,
        err: (e instanceof Error ? e.message : String(e)).slice(0, 300),
      });
    }
  };

  /**
   * Pauses with the file system only (`memory: false`, the SDK's `mode: "filesystem"`): every
   * process ends, the files stay. Already paused (409) is success; missing (E2B's 404) too when
   * `missingOk`.
   */
  const pause = async (id: string, signal: AbortSignal, missingOk: boolean, close = true) => {
    checkId(id);
    // E2B cannot change the network of a paused sandbox, so it is closed first: a VM that
    // resumes (by us or by E2B's own auto-resume) has no network until the rules of a call
    // put one in force
    if (close) await closeNetwork(id, signal);
    try {
      await api.json("POST", `/sandboxes/${enc(id)}/pause`, { body: { memory: false }, signal });
    } catch (e) {
      if (isStatus(e, 409) || (missingOk && isE2BNotFound(e))) return;
      throw e;
    }
  };

  // ---------- template ----------

  const alias = templateAlias(cfg.defaultImage);
  /** The way out when the plugin cannot provide the template itself. */
  const ownTemplateHint =
    'set the device-e2b setting `template` to a template of your own (README "Template")';
  const foreignAlias = (cause?: unknown) =>
    new Error(
      `E2B template alias ${alias} is owned by another E2B team or is public; ${ownTemplateHint}`,
      { cause },
    );

  /**
   * Looks up the alias (unless `rebuild`), else builds it from `cfg.defaultImage` with the calls
   * `Template.build(Template().fromImage(image), alias)` makes in `e2b@2.58.0` (request a build,
   * trigger it, poll its status until ready). Returns the template id. Bound to its own time limit
   * and the extension's lifetime, not to a caller's signal: concurrent callers share it.
   *
   * Only a template of this team that is not public is used: the alias is a predictable name, and
   * a public template under it (another team's) would run agent commands on an image nobody here
   * chose.
   */
  const provisionTemplate = async (rebuild: boolean): Promise<string> => {
    const timeout = AbortSignal.timeout(TEMPLATE_BUILD_TIMEOUT_MS);
    const signal = deps.signal ? AbortSignal.any([timeout, deps.signal]) : timeout;
    const checkTemplateId = (id: unknown, what: string): string => {
      if (typeof id !== "string" || !TEMPLATE_ID_RE.test(id)) {
        throw new Error(`E2B returned an invalid template ${what}: ${JSON.stringify(id)}`);
      }
      return id;
    };
    if (!rebuild) {
      let found: { templateID?: unknown; public?: unknown } | undefined;
      try {
        found = (
          await api.json<{ templateID?: unknown; public?: unknown }>(
            "GET",
            `/templates/aliases/${enc(alias)}`,
            { signal },
          )
        ).data;
      } catch (e) {
        // 403: the alias exists but belongs to another team (the SDK's aliasExists says so)
        if (isStatus(e, 403)) throw foreignAlias(e);
        if (!isE2BNotFound(e)) throw e;
      }
      if (found !== undefined) {
        if (found.public !== false) throw foreignAlias();
        // the alias exists; whether its build is ready shows when a sandbox is created from it
        return checkTemplateId(found.templateID, "id");
      }
    }
    const failed = (detail: string, cause?: unknown) =>
      new Error(
        `E2B template build of ${cfg.defaultImage} (alias ${alias}) failed: ${detail}; ${ownTemplateHint}`,
        { cause },
      );
    /**
     * One build: request it, trigger it (`force` skips E2B's step cache), poll until ready.
     * Resolves the template id, or `{ basePull }` when the build failed at its `[base]` step
     * (pulling the image), which E2B may also answer from a cached earlier failure.
     */
    const buildOnce = async (force: boolean): Promise<string | { basePull: string }> => {
      deps.log.info("device-e2b: building the E2B template from the published image", {
        alias,
        image: cfg.defaultImage,
        force,
      });
      let req: { templateID?: unknown; buildID?: unknown; public?: unknown } | undefined;
      try {
        req = (
          await api.json<{ templateID?: unknown; buildID?: unknown; public?: unknown }>(
            "POST",
            "/v3/templates",
            {
              body: { name: alias, cpuCount: TEMPLATE_CPU_COUNT, memoryMB: TEMPLATE_MEMORY_MB },
              signal,
            },
          )
        ).data;
      } catch (e) {
        if (isStatus(e, 403, 409)) throw foreignAlias(e);
        throw e;
      }
      // templates are created private (the build request has no visibility field); refuse one
      // that is not, rather than run sandboxes from it
      if (req?.public !== false) throw foreignAlias();
      const templateId = checkTemplateId(req.templateID, "id");
      const buildId = checkTemplateId(req.buildID, "build id");
      const build = `/templates/${enc(templateId)}/builds/${enc(buildId)}`;
      try {
        await api.json("POST", `/v2${build}`, {
          body: { fromImage: cfg.defaultImage, steps: [], force },
          signal,
        });
      } catch (e) {
        if (signal.aborted) throw e;
        throw failed(e instanceof Error ? e.message : String(e), e);
      }
      let logsOffset = 0;
      for (;;) {
        const r = await api.json<{
          status?: string;
          logEntries?: unknown[];
          reason?: { message?: string; step?: string };
        }>("GET", `${build}/status`, { query: { logsOffset: String(logsOffset) }, signal });
        logsOffset += Array.isArray(r.data?.logEntries) ? r.data.logEntries.length : 0;
        const status = r.data?.status;
        if (status === "ready") return templateId;
        if (status !== "waiting" && status !== "building") {
          const reason = String(r.data?.reason?.message ?? "no reason given").slice(0, 300);
          if (status === "error" && r.data?.reason?.step === "base") return { basePull: reason };
          throw failed(`${String(status)}: ${reason}`);
        }
        await sleep(TEMPLATE_POLL_MS, signal);
      }
    };
    let built = await buildOnce(false);
    if (typeof built !== "string") {
      // E2B caches a failed `[base]` pull under the step's hash and answers every unforced build
      // of the same image with it (seen with 0.1.0-rc.42): rebuild once without the cache
      deps.log.warn(
        "device-e2b: the template build failed pulling its image; rebuilding once without E2B's cache",
        {
          alias,
          image: cfg.defaultImage,
          reason: built.basePull,
        },
      );
      built = await buildOnce(true);
      if (typeof built !== "string") throw failed(`error: ${built.basePull}`);
    }
    const templateId = built;
    deps.log.info("device-e2b: E2B template ready", { alias, templateId });
    return templateId;
  };

  /** The template ensure of this provider instance (memoised; a failure is not kept). */
  let template: Promise<string> | undefined;
  /**
   * The template to create from: the `template` setting, else {@link provisionTemplate} (shared
   * by concurrent callers). `stale` is a result that turned out unusable (its build not ready):
   * it is replaced by a rebuild, once for all callers that saw it.
   */
  const ensureTemplate = (stale?: Promise<string>): Promise<string> => {
    if (cfg.template) return Promise.resolve(cfg.template);
    if (template === undefined || template === stale) {
      const p: Promise<string> = provisionTemplate(stale !== undefined).catch((e: unknown) => {
        if (template === p) template = undefined;
        throw e;
      });
      template = p;
    }
    return template;
  };

  // ---------- exec ----------

  /** 在沙箱里跑一条命令（envd 的进程流）。 */
  async function run(t: EnvdTarget, o: RunOpts): Promise<RunResult> {
    o.signal.throwIfAborted();
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let used = 0;
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let stopping = false;
    let pid: number | undefined;
    let exitCode: number | null | undefined;
    let killedBySignal = false;
    const collect = (kind: "out" | "err", b64: string) => {
      const data = Buffer.from(b64, "base64");
      const room = o.maxOutputBytes - used;
      if (data.byteLength > room) truncated = true;
      if (room <= 0) return;
      const keep = data.byteLength > room ? data.subarray(0, room) : data;
      used += keep.byteLength;
      (kind === "out" ? out : err).push(keep);
    };

    // 连接只由我们断开：中止 / 超时后先杀进程，宽限期过了才断开（断开本身不会结束沙箱里的进程）
    const conn = new AbortController();
    let grace: { cancel(): void } | undefined;
    let killing: Promise<void> | undefined;
    // 杀进程失败，或杀完宽限期过了流还没结束（还有进程拿着输出）：需要重启沙箱
    let wedged = false;
    // stopped before envd reported the pid: the kill could not name the process, so the start
    // event kills it by pid as soon as it is known
    let killedWithoutPid = false;
    let lateKill: Promise<void> | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      const kill = o.kill;
      if (!kill) {
        conn.abort();
        return;
      }
      killedWithoutPid = pid === undefined;
      killing = (async () => {
        const ok = await kill(pid).catch(() => false);
        if (!ok) {
          wedged = true;
          conn.abort();
          return;
        }
        grace = after(KILL_GRACE_MS, () => {
          wedged = true;
          conn.abort();
        });
      })();
    };
    const timer =
      o.timeoutMs === undefined
        ? undefined
        : after(o.timeoutMs, () => {
            timedOut = true;
            stop();
          });
    const onAbort = () => {
      aborted = true;
      stop();
    };
    o.signal.addEventListener("abort", onAbort, { once: true });

    const envs = o.envdPath || o.env?.PATH !== undefined ? o.env : { PATH: systemPath, ...o.env };
    const req: StartRequest = {
      cmd: o.cmd,
      args: o.args,
      ...(envs && { envs }),
      ...(o.cwd !== undefined && { cwd: o.cwd }),
    };
    let streamError: unknown;
    let feeding: Promise<void> | undefined;
    // stdin: written once the process started, then closed. A failed write (the process may have
    // exited already) kills the process rather than leave it waiting for its request; the agent
    // refuses a partial request, so nothing runs on one. The stream then ends on its own.
    const feed = (p: number | undefined) => {
      const data = o.stdin;
      if (data === undefined || feeding) return;
      feeding = (async () => {
        if (p === undefined) throw new Error("E2B started a process without a pid");
        await envdSendInput(t, p, data, conn.signal);
        // The agent reads exactly its length-prefixed request and usually has exited by now
        // (not_found); closing is a courtesy, not awaited on the command's path.
        void envdCloseStdin(t, p, AbortSignal.timeout(15_000)).catch(() => undefined);
      })().catch(async (e: unknown) => {
        if (p !== undefined && !conn.signal.aborted && !processGone(e)) {
          await envdKill(t, p, AbortSignal.timeout(15_000)).catch(() => undefined);
        }
      });
    };
    try {
      await envdStart(
        t,
        o.user,
        req,
        (e) => {
          if ("start" in e) {
            pid = e.start.pid;
            if (killedWithoutPid && pid !== undefined) {
              const late = pid;
              lateKill = envdKill(t, late, AbortSignal.timeout(15_000)).catch(() => {
                // unconfirmed: the command may still run, so the caller's recovery decides
                wedged = true;
                conn.abort();
              });
            }
            feed(pid);
          } else if ("data" in e) {
            if (e.data.stdout) collect("out", e.data.stdout);
            if (e.data.stderr) collect("err", e.data.stderr);
          } else if ("end" in e) {
            exitCode = exitCodeOf(e.end);
            killedBySignal = !e.end.exited && e.end.status === "signal: killed";
          }
        },
        conn.signal,
        o.stdin !== undefined,
      );
    } catch (e) {
      streamError = e;
    }
    await feeding;
    // 杀进程（必要时重启沙箱）完成后才返回：调用方接着用沙箱时它已结束
    await killing;
    await lateKill;
    grace?.cancel();
    const ended = wedged
      ? !!o.recover &&
        (await o.recover().then(
          () => true,
          () => false,
        ))
      : exitCode !== undefined;
    timer?.cancel();
    o.signal.removeEventListener("abort", onAbort);
    const result = {
      ended,
      stdout: Buffer.concat(out),
      stderr: Buffer.concat(err),
      truncated,
      timedOut,
      aborted,
    };
    if (timedOut || aborted) return { ...result, exitCode: null };
    if (streamError !== undefined) throw streamError;
    if (exitCode === undefined) throw new Error("E2B process stream ended without an exit status");
    return { ...result, exitCode, killedBySignal };
  }

  /**
   * 杀掉一条命令：以沙箱用户跑杀进程脚本（按会话杀掉它派生的全部进程），再按 pid 让 envd 发 SIGKILL 兜底
   * （只结束会话首进程）。不受调用方 signal 影响（它往往正是已中止的那个）。返回脚本是否确实跑完；
   * 没跑完（起不来、超时、连不上）时由 {@link reboot} 兜底。
   */
  const killer = (t: EnvdTarget, ctl: string) => async (pid: number | undefined) => {
    const ok = await run(t, {
      user: SANDBOX_USER,
      cmd: "/bin/sh",
      args: ["-c", KILL_SCRIPT, "capybara-kill", ctl],
      cwd: "/",
      maxOutputBytes: 4096,
      timeoutMs: 15_000,
      signal: AbortSignal.timeout(20_000),
    }).then(
      (r) => r.exitCode === 0,
      () => false,
    );
    if (pid !== undefined)
      await envdKill(t, pid, AbortSignal.timeout(15_000)).catch(() => undefined);
    return ok;
  };

  /**
   * Last resort: reboot the sandbox. Pause it without memory, then connect with `memory: false`
   * (the SDK `e2b@2.58.0`'s `Sandbox.connect(id, { onResume: "reboot" })`, sent as well in case a
   * control plane ignored the pause's `memory`): a cold start from the disk state, every process
   * ends, /workspace stays; data not yet written to disk may be lost. Used only when the kill script
   * did not finish, or the command's output stream is still open after the kill grace period. Not
   * bound to the caller's signal.
   */
  const reboot = async (id: string, survivorSignal?: AbortSignal) => {
    deps.log.warn("device-e2b: could not stop a command cleanly; rebooting the sandbox", {
      sandboxId: id,
    });
    const signal = survivorSignal ?? AbortSignal.timeout(120_000);
    // the reboot keeps the network the VM has: the caller's rules are in force and stay so
    if (survivorSignal) {
      if ((await inspectState(id, signal)) !== "running")
        throw new Error("A paused VM must not be woken by kill.");
      // A 409 can be an unrelated pause. Do not connect in that case.
      await api.json("POST", `/sandboxes/${enc(id)}/pause`, { body: { memory: false }, signal });
    } else await pause(id, signal, false, false);
    const r = await api.json<SandboxInfo>("POST", `/v2/sandboxes/${enc(id)}/connect`, {
      body: { timeout: cfg.timeoutSeconds, memory: false },
      signal,
    });
    const target = targetOf({ ...r.data, sandboxID: r.data?.sandboxID ?? id });
    if (target.sandboxId !== id) throw new Error("E2B connected a different sandbox.");
    if (r.status !== 201 || (await inspectState(id, signal)) !== "running")
      throw new Error("E2B cold restart is unconfirmed.");
    await harden(target, signal, false);
    if (!survivorSignal) await drainStops(target, signal);
    return target;
  };

  /** 文件操作：connect 后跑一个小脚本；被中止就以中止原因失败。 */
  const fileOp = async (
    t: EnvdTarget,
    o: Omit<RunOpts, "signal" | "kill" | "recover" | "cmd" | "cwd" | "timeoutMs">,
    signal: AbortSignal,
  ): Promise<RunResult> => {
    const r = await run(t, {
      ...o,
      cmd: "/bin/sh",
      cwd: "/",
      timeoutMs: FILE_OP_TIMEOUT_MS,
      signal,
    });
    if (r.aborted) throw abortReason(signal);
    if (r.timedOut) throw new Error("sandbox file operation timed out");
    return r;
  };

  /**
   * Runs `LIST_SCRIPT` in the sandbox as the sandbox user (links resolve there), under the
   * in-sandbox time limit; an abort returns at once (the read-only script ends at its time limit at
   * worst).
   */
  const listOp = async (
    id: string,
    op: "list" | "scan",
    path: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<RunResult> => {
    const t = await attach(id, signal);
    return fileOp(
      t,
      {
        user: SANDBOX_USER,
        env: { PATH: test.listPath ?? LIST_PATH },
        args: [
          "-c",
          LIST_WRAPPER,
          "capybara-list",
          String(LIST_TIMEOUT_SECONDS),
          LIST_SCRIPT,
          op,
          path,
          String(limit),
        ],
        maxOutputBytes: LIST_MAX_OUTPUT_BYTES,
      },
      signal,
    );
  };

  const stderrOf = (r: RunResult) => r.stderr.toString("utf8").trim().slice(0, 500);

  /**
   * The network this plugin enforces for the public network of `rules` (README "Network policy"):
   * an allowlist of the given hosts, no network at all (an empty allowlist, or a deployment
   * without domain allowlists, which degrades an allowlist to none, never to open), or for `"open"`
   * the internet with `denyOut` of the private, loopback, CGNAT and link-local ranges
   * (`OPEN_PUBLIC_DENIED`: private and metadata ranges stay closed in every case). Residual: E2B
   * serves the microVM metadata endpoint (Firecracker MMDS at 169.254.169.254) whatever `denyOut`
   * says, under an allowlist too (verified live 2026-11-14).
   */
  const policyOf = (rules: OperationRules): NetworkPolicy => {
    if (rules.publicNetwork === "open") return { kind: "open-public" };
    const hosts = rules.publicNetwork.allowlist;
    // the one choke point: only names reach E2B's allowOut, never an IP or a CIDR (a host that
    // `allowOut` takes as an address would open a destination the deny list is meant to close)
    for (const host of hosts) {
      const problems = validateAllowHost(host);
      if (problems.length > 0) {
        throw new Error(`invalid allowlist host ${JSON.stringify(host)}: ${problems.join("; ")}`);
      }
    }
    if (!cfg.domainAllowlist && hosts.length > 0) {
      deps.log.warn(
        "device-e2b: domain allowlists are disabled for this deployment (domainAllowlist is false); network allowlist degraded to none",
      );
      return { kind: "none" };
    }
    return hosts.length > 0 ? { kind: "allowlist", hosts: [...hosts] } : { kind: "none" };
  };

  /** Throws for rules this provider cannot apply: outside the sandbox, or directory-scoped writes. */
  const checkRules = (rules: OperationRules, command = false) => {
    if (rules.outsideSandbox === true) {
      throw new SandboxScopeDeniedError(
        "device-e2b has no owner and runs nothing outside its sandbox",
      );
    }
    if (command && rules.writeRoots !== "instance") {
      throw new SandboxScopeDeniedError(
        "device-e2b confines no directory inside its VM: a command's write roots must be the whole instance",
      );
    }
  };

  /**
   * The VM's recorded state from `GET /sandboxes/{id}`: a pure read (it never connects, resumes or
   * changes the VM; it works on a paused one). A missing VM → SandboxGoneError.
   */
  const sandboxInfo = async (
    id: string,
    signal: AbortSignal,
  ): Promise<Parameters<typeof appliedNetworkOf>[0]> => {
    signal.throwIfAborted();
    checkId(id);
    try {
      return (
        (
          await api.json<Parameters<typeof appliedNetworkOf>[0]>("GET", `/sandboxes/${enc(id)}`, {
            signal,
          })
        ).data ?? {}
      );
    } catch (e) {
      if (isE2BNotFound(e))
        throw new SandboxGoneError(`sandbox ${id} no longer exists`, { cause: e });
      throw e;
    }
  };

  /**
   * Puts the public network of `rules` in force on the VM (the most recent rules win, never wider):
   * reads the network the VM applies (`GET /sandboxes/{id}`) and, when it differs, replaces it
   * (`PUT /sandboxes/{id}/network`, which E2B applies to the running VM at once, running processes
   * and device services included). The VM must be connected (running). A missing VM →
   * SandboxGoneError. E2B has no private-host admission (`privateHosts` is not declared): the
   * private ranges are in `denyOut` in every policy.
   */
  const orderPolicy = (id: string, rules: OperationRules, signal: AbortSignal) =>
    whenSettled(signal, () =>
      withBinding(id, signal, () => history.order(id, JSON.stringify(policyOf(rules)))),
    );
  type PolicyOrder = Awaited<ReturnType<typeof orderPolicy>>;
  /**
   * Runs `step` again while another call's network update on the VM is in flight (parallel calls
   * that need the same change: the first writes it, the others wait and then find it applied).
   * Rules superseded by a newer call still fail at once; the wait is bounded.
   */
  const whenSettled = async <T>(signal: AbortSignal, step: () => Promise<T>): Promise<T> => {
    const until = Date.now() + (test.networkBusyWaitMs ?? NETWORK_BUSY_WAIT_MS);
    for (;;) {
      try {
        return await step();
      } catch (e) {
        if (!(e instanceof NetworkBusyError) || Date.now() >= until) throw e;
        await sleep(NETWORK_BUSY_POLL_MS, signal);
      }
    }
  };
  const connectWithRules = async (
    id: string,
    rules: OperationRules,
    signal: AbortSignal,
    minSeconds = 0,
    ticket?: PolicyOrder,
  ) => {
    const order = ticket ?? (await orderPolicy(id, rules, signal));
    const t = await attach(id, signal, minSeconds);
    await applyRules(id, rules, signal, order);
    return t;
  };
  const applyRules = async (
    id: string,
    rules: OperationRules,
    signal: AbortSignal,
    order: PolicyOrder,
  ) => {
    if (order.cleanup) await cleanupAfterUpdate(id, order.ticket, signal, true);
    const policy = policyOf(rules);
    const applied = appliedNetworkOf(await sandboxInfo(id, signal));
    if (sameNetwork(applied, policy))
      return whenSettled(signal, () => history.checkOrder(id, order, false));
    // A narrower network does not necessarily cut what is connected: E2B documents nothing about
    // established connections. So everything that runs in the VM beyond the call itself (every
    // command of every session, background and foreground, and the device service processes) is
    // killed BEFORE the update, while the network still lets the FINs of the killed connections
    // through, and again after it; only then does the call go on. The call's own command has not
    // started yet.
    let seen: AppliedNetwork | null = applied;
    const before = await whenSettled(signal, async () => {
      // another call may have put the same network in force while this one waited
      const now = seen ?? appliedNetworkOf(await sandboxInfo(id, signal));
      seen = null;
      if (sameNetwork(now, policy)) {
        await history.checkOrder(id, order, false);
        return undefined;
      }
      await history.checkOrder(id, order, true);
      return { now };
    });
    if (before === undefined) return;
    const cut = narrows(before.now, policy);
    let submitted = false;
    try {
      if (cut) await killRunningWork(id, signal);
      signal.throwIfAborted();
      submitted = true;
      await updateNetwork(api, id, updateNetworkOf(policy), signal);
    } catch (e) {
      // A lost PUT response cannot be fenced by E2B. Keep the writer until there is
      // a definite response. No later caller may assume an outstanding write is harmless.
      if (!submitted || refusedWrite(e)) await history.settle(id, order.ticket);
      if (!isE2BNotFound(e)) throw e;
      // E2B answers 404 for a sandbox that is not running as well as for a missing one: ask which
      // (a missing one throws SandboxGoneError here; one that exists is an ordinary, retryable
      // error: it was paused meanwhile, and nothing was applied)
      await sandboxInfo(id, signal);
      throw new Error(
        `device-e2b: E2B refused the network update of sandbox ${id} (answered 404 although it exists, most likely paused meanwhile); nothing was applied, retry`,
        { cause: e },
      );
    }
    if (cut) await cleanupAfterUpdate(id, order.ticket, signal, false);
    else await history.settle(id, order.ticket);
    deps.log.info("device-e2b: sandbox network updated", { sandboxId: id, network: policy.kind });
  };

  // Persist the definite PUT result before observing caller cancellation. A fresh
  // policy call can repeat the owed sweep, even if the network already matches.
  const cleanupAfterUpdate = async (
    id: string,
    ticket: string,
    signal: AbortSignal,
    retry: boolean,
  ) => {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)]);
    await history.claimCleanup(id, ticket, retry);
    try {
      await killRunningWork(id, bounded);
      bounded.throwIfAborted();
    } catch (error) {
      await history.settle(id, ticket, true);
      throw error;
    }
    await history.settle(id, ticket);
  };

  /**
   * Whether `policy` reaches less than the network a VM applied (pure, conservative): an unknown
   * applied network, an open one replaced by an allowlist or none, an allowlist replaced by none or
   * by one that lacks one of its hosts (a host the new list covers by a wildcard counts as kept).
   */
  const narrows = (applied: AppliedNetwork | null, policy: NetworkPolicy): boolean => {
    if (applied === null) return true;
    if (applied.mode === "none") return false;
    if (policy.kind === "open-public") return false;
    if (applied.mode === "open-public") return true;
    if (policy.kind === "none") return true;
    const covered = (h: string) =>
      policy.hosts.some((p) =>
        p === h ? true : p.startsWith("*.") && !h.startsWith("*.") && h.endsWith(p.slice(1)),
      );
    return applied.allowHosts.some((h) => !covered(h));
  };

  /**
   * Kills what runs in the VM besides a call's own command: every wrapped command (background and
   * foreground, any session) and the device service processes (the service user's). A survivor
   * ends with a reboot of the VM, the last resort every kill has here.
   */
  const killRunningWork = async (id: string, signal: AbortSignal) => {
    const t = await targetIfRunning(id, signal);
    if (t === undefined)
      throw new DeviceRequestNotSentError("E2B paused during network cleanup. Retry on resume.");
    const r = await fileOp(
      t,
      {
        user: SANDBOX_USER,
        args: ["-c", KILL_ALL_SCRIPT, "capybara-kill-all"],
        maxOutputBytes: 64 * 1024,
      },
      signal,
    );
    if (r.exitCode !== 0) {
      signal.throwIfAborted();
      await reboot(id, signal);
      return;
    }
    // the services run as their own user: root ends every process of it (the kernel's next
    // ensure starts them again, reviewed)
    const svc = await fileOp(
      t,
      {
        user: ROOT_USER,
        args: [
          "-c",
          `pkill -KILL -u ${SERVICE_USER} 2>/dev/null; exit 0`,
          "capybara-kill-services",
        ],
        maxOutputBytes: STDERR_ROOM,
      },
      signal,
    );
    if (svc.exitCode !== 0) throw new Error(`cannot stop the device services: ${stderrOf(svc)}`);
  };

  // ---------- operations (permission profiles) ----------

  /**
   * The envd target of a running VM, or undefined when it is paused: `GET /sandboxes/{id}` answers
   * its state and access token without connecting (connect would resume it). A missing VM throws
   * SandboxGoneError.
   */
  const targetIfRunning = async (
    id: string,
    signal: AbortSignal,
    forStop = false,
  ): Promise<EnvdTarget | undefined> => {
    signal.throwIfAborted();
    checkId(id);
    await requireActive(id, signal);
    let info: SandboxInfo | undefined;
    try {
      info = (await api.json<SandboxInfo>("GET", `/sandboxes/${enc(id)}`, { signal })).data;
    } catch (e) {
      if (isE2BNotFound(e))
        throw new SandboxGoneError(`sandbox ${id} no longer exists`, { cause: e });
      throw e;
    }
    if (info?.state !== "running") return undefined;
    const target = targetOf({ ...info, sandboxID: info.sandboxID ?? id });
    if (target.sandboxId !== id) throw new Error("E2B returned a different sandbox.");
    await harden(target, signal);
    if (!forStop) await drainStops(target, signal);
    return target;
  };

  /** Envd answers 502 for a VM that was paused meanwhile: not running, never resumed here. */
  const pausedMeanwhile = (e: unknown) => isStatus(e, 502);

  /** The environment of one command: its marker (last: a caller's variable never replaces it). */
  const commandEnv = (ctl: string, extra: Record<string, string> | undefined) => {
    const env: Record<string, string> = { HOME: "/workspace", LANG: "C.UTF-8" };
    for (const [k, v] of Object.entries(extra ?? {})) {
      if (!ENV_KEY_RE.test(k)) throw new Error(`invalid environment variable name: ${k}`);
      env[k] = v;
    }
    env[EXEC_MARKER] = ctl;
    return env;
  };

  /**
   * What a failed command may have met: a private address in its command line. E2B refuses
   * private addresses (they belong to the hosting provider's infrastructure) silently, at the
   * network layer, so the command only fails; this names the reason (never an ask: nothing is
   * reported in `network`, and no host can be allowed).
   */
  const privateHint = (text: string): string | undefined => {
    const literals = text.match(
      /\b(?:\d{1,3}\.){3}\d{1,3}\b|\[?\b(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}\b\]?/g,
    );
    for (const m of literals ?? []) {
      try {
        const cls = classifyAddress(m.replace(/^\[|\]$/g, ""));
        if (cls === "private" || cls === "cgnat" || cls === "ula") return PRIVATE_ADDRESS_REFUSAL;
      } catch {
        // not an address
      }
    }
    return undefined;
  };

  const inspectState = async (id: string, signal: AbortSignal) => {
    checkId(id);
    try {
      const info = (await api.json<SandboxInfo>("GET", `/sandboxes/${enc(id)}`, { signal })).data;
      if (info?.sandboxID !== id || (info.state !== "running" && info.state !== "paused"))
        throw new Error("E2B returned an unverified VM state.");
      return info.state;
    } catch (e) {
      if (isE2BNotFound(e))
        throw new SandboxGoneError("E2B confirmed this VM no longer exists.", { cause: e });
      throw e;
    }
  };

  // A missing row may be hidden by RLS. Reserve the exact trusted handle first.
  // Only create can supply the device name and replace this inert row with a binding.
  const retirement = async (id: string, signal: AbortSignal) => {
    const state = await inspectState(id, signal);
    const claimed = await history.reserveRetirement(id);
    if (claimed.lifecycle === "active")
      throw new DeviceRequestNotSentError("The E2B binding changed. Retry the call.");
    if (claimed.lifecycle === "retired") return true;
    if (claimed.lifecycle !== "retiring")
      throw new DeviceRequestNotSentError("E2B device is restarting. Retry shortly.");
    if (state === "paused") return false;
    await history.transition(id, "retiring", "pausing");
    try {
      await api.json("POST", `/sandboxes/${enc(id)}/pause`, { body: { memory: false }, signal });
      if ((await inspectState(id, signal)) !== "paused")
        throw new Error("E2B did not confirm the pause.");
      await history.transition(id, "pausing", "retired");
      return true;
    } catch (e) {
      signal.throwIfAborted();
      if (refusedWrite(e)) await history.transition(id, "pausing", "retiring");
      throw new DeviceRequestNotSentError(
        "E2B device unavailable. Its previous instance could not be confirmed cold-stopped. Files were retained.",
      );
    }
  };
  const requireActive = async (id: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    checkId(id);
    const b = await history.get(id);
    if (b?.lifecycle === "active") {
      if (Number(b.cold_through_ms) >= Date.now())
        throw new DeviceRequestNotSentError(
          "The E2B device is starting. Retry after the two-minute command clock window.",
        );
      return;
    }
    if (!(await retirement(id, signal)))
      throw new DeviceReplacementRequiredError(
        "A paused E2B snapshot needs cold replacement on the retained file system.",
      );
    throw new SandboxGoneError(
      "The previous E2B instance was retired. Rebuild on the retained file system.",
    );
  };
  const withBinding = async <T>(id: string, signal: AbortSignal, work: () => Promise<T>) => {
    try {
      return await work();
    } catch (e) {
      if (e instanceof MissingBindingError) {
        try {
          await requireActive(id, signal);
        } catch (error) {
          if (error instanceof DeviceReplacementRequiredError)
            throw new DeviceRequestNotSentError("E2B needs cold replacement before dispatch.", {
              cause: new SandboxGoneError("The old instance cannot resume.", { cause: error }),
            });
          if (error instanceof SandboxGoneError && !isE2BNotFound(error.cause))
            throw new DeviceRequestNotSentError("The E2B device is restarting. Retry shortly.", {
              cause: error,
            });
          throw error;
        }
      }
      throw e;
    }
  };
  const bindForCreate = async (id: string, name: string, signal: AbortSignal) => {
    checkId(id);
    const binding = await history.get(id);
    if (binding?.lifecycle !== "active") {
      const confirmed = await retirement(id, signal);
      if (!confirmed) {
        // Only an authorized create may discard an old memory snapshot. Never infer a cold
        // stop from GET paused, or treat an unverified restart as loss of the file system.
        if ((await inspectState(id, signal)) !== "paused")
          throw new DeviceRequestNotSentError(
            "The retained E2B VM is not paused. Cold restart unavailable.",
          );
        await history.transition(id, "retiring", "rebuilding");
        const r = await api
          .json<SandboxInfo>("POST", `/v2/sandboxes/${enc(id)}/connect`, {
            body: { timeout: cfg.timeoutSeconds, memory: false },
            signal,
          })
          .catch(async (e: unknown) => {
            if (refusedWrite(e)) await history.transition(id, "rebuilding", "retiring");
            signal.throwIfAborted();
            throw new DeviceRequestNotSentError(
              "E2B could not verify the cold restart. Files were retained. Retry shortly.",
            );
          });
        if (
          r.status !== 201 ||
          r.data?.sandboxID !== id ||
          (await inspectState(id, signal)) !== "running"
        )
          throw new DeviceRequestNotSentError(
            "E2B did not confirm a cold connect. Files were retained.",
          );
        await history.transition(id, "rebuilding", "retired");
      }
    }
    await history.activate(id, name);
  };

  /**
   * One command, waited for: the VM is connected (resumed when paused), the public network of the
   * call's rules is put in force, then the wrapper runs under `ctl` as the sandbox user.
   */
  const execCommand = async (
    h: SandboxHandle,
    given: ExecRequest,
    signal: AbortSignal,
  ): Promise<ExecResult> => {
    signal.throwIfAborted();
    const req = parseExecRequest(given);
    const issued = deviceExecTagTime(req.tag);
    if (issued === null || issued > Date.now() + CLOCK_SKEW_MS)
      throw new Error("Invalid or future command tag.");
    if (req.background !== undefined)
      throw new Error("Foreground exec cannot carry background fields.");
    checkRules(req.rules, true);
    const ctl = execControlPath(req.tag);
    const env = commandEnv(ctl, req.env);
    checkId(h.id);
    const admitted = await whenSettled(signal, () =>
      withBinding(h.id, signal, () =>
        history.admit(h.id, req, false, JSON.stringify(policyOf(req.rules))),
      ),
    );
    const t = await connectWithRules(
      h.id,
      req.rules,
      signal,
      Math.ceil(req.timeoutMs / 1000) + TIMEOUT_MARGIN_SECONDS,
      admitted.order,
    );
    const wrapper = execArgs(ctl, req.command, req.timeoutMs, systemPath, bgDir, stopDir);
    const r = await run(t, {
      user: SANDBOX_USER,
      cmd: "/bin/sh",
      args: ["-c", SETSID_LAUNCH, "capybara-launch", systemPath, ...wrapper],
      env,
      envdPath: true,
      cwd: req.cwd ?? "/workspace",
      maxOutputBytes: req.maxOutputBytes,
      timeoutMs: req.timeoutMs,
      signal,
      kill: killer(t, ctl),
      // Log a failed recovery without recording a terminal status or exposing the VM response.
      recover: () =>
        reboot(h.id)
          .then(() => undefined)
          .catch((e: unknown) => {
            deps.log.warn(
              "device-e2b: sandbox reboot failed; the stuck command may still be running",
              {
                sandboxId: h.id,
                err: e instanceof E2BHttpError ? `HTTP ${e.status}` : "unconfirmed",
              },
            );
            throw e;
          }),
    });
    // Only a recorded cancellation and a signal together identify a tagged kill.
    // Preserve ordinary numeric exits and unrelated signals.
    const cancelled = r.ended && (await history.finish(h.id, req.tag));
    const hint = r.exitCode !== 0 && !r.aborted ? privateHint(req.command) : undefined;
    const stderr = decodeOutput(r.stderr, r.truncated);
    return {
      exitCode: cancelled && r.killedBySignal ? null : r.exitCode,
      stdout: decodeOutput(r.stdout, r.truncated),
      stderr:
        hint === undefined
          ? stderr
          : `${stderr}${stderr === "" || stderr.endsWith("\n") ? "" : "\n"}${hint}\n`,
      truncated: r.truncated,
      timedOut: r.timedOut,
    };
  };

  /** Runs one op of the background script in the VM, as the sandbox user. */
  const backgroundOp = (
    t: EnvdTarget,
    op: "launch" | "status" | "tail",
    request: unknown,
    signal: AbortSignal,
    o: { env?: Record<string, string>; cwd?: string } = {},
  ) =>
    run(t, {
      user: SANDBOX_USER,
      cmd: "/usr/bin/python3",
      args: ["-I", "-c", bgScript, op, JSON.stringify(request)],
      envdPath: true,
      cwd: o.cwd ?? "/",
      ...(o.env && { env: o.env }),
      maxOutputBytes: 1024 * 1024,
      timeoutMs: 30_000,
      signal,
    });

  /**
   * Only the first admission connects the VM, applies the rules and launches the supervisor.
   * A repeated start returns the original database timestamp without resuming the VM.
   */
  const startCommand = async (
    h: SandboxHandle,
    given: ExecRequest,
    signal: AbortSignal,
  ): Promise<{ startedAt: string }> => {
    signal.throwIfAborted();
    const req = parseExecRequest(given);
    const issued = deviceExecTagTime(req.tag);
    if (issued === null || issued > Date.now() + CLOCK_SKEW_MS)
      throw new Error("Invalid or future command tag.");
    checkRules(req.rules, true);
    checkId(h.id);
    let admitted: Awaited<ReturnType<typeof history.admit>>;
    for (;;) {
      signal.throwIfAborted();
      admitted = await whenSettled(signal, () =>
        withBinding(h.id, signal, () =>
          history.admit(h.id, req, true, JSON.stringify(policyOf(req.rules))),
        ),
      );
      if (admitted.startedAt) return { startedAt: admitted.startedAt };
      if (admitted.owner) break;
      await sleep(30, signal);
    }
    const owner = admitted.owner;
    try {
      const t = await connectWithRules(
        h.id,
        req.rules,
        signal,
        Math.ceil(req.timeoutMs / 1000) + TIMEOUT_MARGIN_SECONDS,
        admitted.order,
      );
      const ctl = execControlPath(req.tag);
      const launch = () =>
        backgroundOp(
          t,
          "launch",
          {
            tag: req.tag,
            argv: [
              "/bin/sh",
              "-c",
              SETSID_LAUNCH,
              "capybara-launch",
              systemPath,
              ...execArgs(ctl, req.command, req.timeoutMs, systemPath, bgDir, stopDir),
            ],
            maxOut: req.maxOutputBytes,
            timeoutMs: req.timeoutMs,
            stopDir,
            wrapper: true,
            background: req.background,
          },
          signal,
          { env: commandEnv(ctl, req.env), cwd: req.cwd ?? "/workspace" },
        );
      let r = await launch();
      if (r.exitCode !== 0 && !r.aborted) {
        // a template of your own without the records directory: made here as root, once
        await fileOp(
          t,
          {
            user: ROOT_USER,
            args: [
              "-c",
              `mkdir -p "$1" && chown ${SANDBOX_USER}:${SANDBOX_USER} "$1" && chmod 0700 "$1"`,
              "capybara-records-dir",
              bgDir,
            ],
            maxOutputBytes: STDERR_ROOM,
          },
          signal,
        );
        r = await launch();
      }
      if (r.aborted) throw abortReason(signal);
      if (r.exitCode !== 0) {
        throw new Error(`device-e2b: starting the background command failed: ${stderrOf(r)}`);
      }
      // the launch is once per tag (an exclusive marker), whoever starts it and however often: a
      // repeated start answers the first start's time and starts nothing
      const { startedAt } = parseLaunchAnswer(r.stdout.toString("utf8"));
      await history.launched(h.id, req.tag, owner, startedAt);
      return { startedAt };
    } catch (e) {
      await history.release(h.id, req.tag, owner);
      throw e;
    }
  };

  const statusOf = async (h: SandboxHandle, tag: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!SANDBOX_TAG_RE.test(tag)) throw new Error("invalid sandbox tag");
    const state = await withBinding(h.id, signal, () => history.state(h.id, tag));
    if (state === "too_old") return { state: "too_old" } as const;
    const t = await targetIfRunning(h.id, signal);
    if (t === undefined)
      return state === "pending"
        ? ({ state: "running" } as const)
        : ({ state: "exited", exitCode: null } as const);
    let r: RunResult;
    try {
      r = await backgroundOp(t, "status", { tag }, signal);
    } catch (e) {
      if (pausedMeanwhile(e))
        return state === "pending"
          ? ({ state: "running" } as const)
          : ({ state: "exited", exitCode: null } as const);
      throw e;
    }
    if (r.aborted) throw abortReason(signal);
    if (r.exitCode !== 0) throw new Error(`cannot read the status of ${tag}: ${stderrOf(r)}`);
    const status = execStatus(parseStatusAnswer(r.stdout.toString("utf8")));
    if (state === "stopped" && status.state !== "exited")
      return { state: "exited", exitCode: null } as const;
    // A lost launch reply can leave admission pending even after the VM
    // recorded the deadline. A bare null exit still carries no proof.
    if (
      state === "pending" &&
      !(status.state === "exited" && (status.exitCode !== null || status.timedOut))
    )
      return { state: "running" } as const;
    if (status.state === "exited" && state === "launched") await history.finish(h.id, tag);
    if (status.state === "unknown" && (state === "launched" || state === "finished"))
      return { state: "exited", exitCode: null } as const;
    return status;
  };

  const tailOf = async (
    h: SandboxHandle,
    args: { tag: string; fromByte: number; maxBytes: number },
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted();
    if (!SANDBOX_TAG_RE.test(args.tag)) throw new Error("invalid sandbox tag");
    if (!Number.isSafeInteger(args.fromByte) || args.fromByte < 0) {
      throw new RangeError("fromByte must be a non-negative integer");
    }
    const empty = { stdout: "", stderr: "", nextByte: args.fromByte, truncated: false };
    const t = await targetIfRunning(h.id, signal);
    if (t === undefined) return empty;
    const max = Math.min(
      DEVICE_BACKGROUND_TAIL_MAX_BYTES,
      Math.max(DEVICE_BACKGROUND_TAIL_MIN_BYTES, Math.trunc(args.maxBytes)),
    );
    let r: RunResult;
    try {
      r = await backgroundOp(t, "tail", { tag: args.tag, from: args.fromByte, max }, signal);
    } catch (e) {
      if (pausedMeanwhile(e)) return empty;
      throw e;
    }
    if (r.aborted) throw abortReason(signal);
    if (r.exitCode !== 0) throw new Error(`cannot read the output of ${args.tag}: ${stderrOf(r)}`);
    // the window is the command's output byte for byte: no refusal text is added to it (a
    // foreground command that failed against a private address gets the text in its stderr)
    return parseTailAnswer(r.stdout.toString("utf8"));
  };

  /**
   * Install the persistent barrier first. A delayed wrapper sees it before running the
   * command. A wrapper which already passed that check is visible to the process scan.
   * A failure at either step leaves the database intent pending for the next replica.
   */
  const stopInVm = async (target: EnvdTarget, tags: string[], signal: AbortSignal) => {
    const barrier = await fileOp(
      target,
      {
        user: ROOT_USER,
        args: [
          "-c",
          'exec python3 -I -c "$@"',
          "capybara-stop-barrier",
          `import os,sys
d=sys.argv[1]
os.makedirs(d, mode=0o755, exist_ok=True)
os.chmod(d, 0o755)
for tag in sys.argv[2:]:
    with open(os.path.join(d,tag),"wb") as marker:
        os.fsync(marker.fileno())
for path in [d, os.path.dirname(d)]:
    fd=os.open(path, os.O_RDONLY|os.O_DIRECTORY)
    os.fsync(fd)
    os.close(fd)`,
          stopDir,
          ...tags,
        ],
        maxOutputBytes: 4096,
      },
      signal,
    );
    if (barrier.exitCode !== 0) throw new Error("Could not persist the E2B stop barrier.");
    const r = await fileOp(
      target,
      {
        user: SANDBOX_USER,
        args: ["-c", killScript, "capybara-kill", ...tags],
        maxOutputBytes: 128 * 1024,
      },
      signal,
    );
    if (r.exitCode === 1) {
      // A proven survivor requires a cold restart. Keep this drain in charge and
      // refresh the envd target used by its caller before any new work.
      Object.assign(target, await reboot(target.sandboxId, signal));
    } else if (r.exitCode !== 0)
      throw new Error("The VM did not confirm that the commands stopped.");
    await history.complete(target.sandboxId, tags);
    return parseKilled(r.stdout.toString("utf8"), tags);
  };

  /**
   * Runs {@link HARDEN_SCRIPT} as root on a VM before any sandbox-user command; every target
   * passes here. A VM that fails it is refused (fail closed): nothing runs on it as the sandbox
   * user.
   */
  const harden = async (t: EnvdTarget, signal: AbortSignal, restart = true): Promise<void> => {
    const r = await run(t, {
      user: ROOT_USER,
      cmd: "/bin/sh",
      args: [
        "-c",
        HARDEN_SCRIPT,
        "capybara-harden",
        test.hardening?.root ?? "",
        String(test.hardening?.uid ?? 0),
      ],
      cwd: "/",
      maxOutputBytes: STDERR_ROOM,
      timeoutMs: 30_000,
      signal,
    });
    if (r.aborted) throw abortReason(signal);
    if (r.exitCode === STALE_PROCESS_EXIT) {
      // A login account's process ran before this boot's hardening. A cold restart ends every
      // process, then the restart hardens the new boot; the caller's target is updated in place.
      if (restart) {
        deps.log.warn("device-e2b: a process ran before the VM hardening; cold-restarting", {
          sandboxId: t.sandboxId,
        });
        Object.assign(t, await reboot(t.sandboxId));
        return;
      }
      throw new Error(
        `device-e2b: the VM failed its security hardening, also after a cold restart: ${stderrOf(r)}. Suspend and resume the device to start it fresh, or reset its files.`,
      );
    }
    if (r.exitCode !== 0 || r.stdout.toString("utf8").trim() !== "hardened") {
      throw new Error(`device-e2b: the VM failed its security hardening: ${stderrOf(r)}`);
    }
  };

  const drainStops = async (target: EnvdTarget, signal: AbortSignal) => {
    for (;;) {
      signal.throwIfAborted();
      const owed = await history.pending(target.sandboxId);
      if (!owed.length) return;
      await stopInVm(target, owed, signal);
    }
  };

  const killTags = async (h: SandboxHandle, tags: string[], signal: AbortSignal) => {
    signal.throwIfAborted();
    const requested = [...new Set(tags)];
    if (tags.length > 1000) throw new Error("Too many command tags.");
    // Only protocol-9 command tags have an issuance time and can earn stop receipts.
    // Old UUIDv7 receipts remain valid even after the command history is pruned.
    const issued = requested.map((tag) => {
      const time = deviceExecTagTime(tag);
      if (time === null) throw new Error("Invalid sandbox tag. Expected UUIDv7.");
      return { tag, time };
    });
    if (!requested.length) return { killed: [], stopped: [] };
    let pending: Set<string>;
    try {
      pending = await history.cancel(h.id, requested);
    } catch (e) {
      if (!(e instanceof MissingBindingError)) throw e;
      try {
        const cold = await retirement(h.id, signal);
        // A legacy holder has no journal yet. Its old tags are fenced when create binds it.
        const through = Number((await history.get(h.id))?.cold_through_ms ?? -1);
        return {
          killed: [],
          stopped: cold ? issued.filter(({ time }) => time <= through).map(({ tag }) => tag) : [],
        };
      } catch (error) {
        if (error instanceof SandboxGoneError && isE2BNotFound(error.cause))
          return { killed: [], stopped: requested };
        throw error;
      }
    }
    if (!pending.size) return { killed: [], stopped: requested };
    let target: EnvdTarget | undefined;
    try {
      target = await targetIfRunning(h.id, signal, true);
    } catch (e) {
      if (!(e instanceof SandboxGoneError && isE2BNotFound(e.cause))) throw e;
      // The control plane confirms deletion of this bound VM, including its processes.
      await history.complete(h.id, [...pending]);
      return { killed: [], stopped: requested };
    }
    if (target) {
      try {
        const killed = await stopInVm(target, [...pending], signal);
        return { killed, stopped: requested };
      } catch (e) {
        if (!pausedMeanwhile(e)) throw e;
      }
    }
    return { killed: [], stopped: requested.filter((tag) => !pending.has(tag)) };
  };

  // ---------- device services (browser use spec §5-6, src/services.ts) ----------

  const stoppedService = (name: string): DeviceServiceStatus => ({
    name,
    state: "stopped",
    startedAt: null,
    stateDir: serviceStateDir(name),
  });

  /**
   * Runs the service manager in the VM as the service user (after preparing that user, its roots
   * and the workspace downloads directory on a start). `start` connects (resumes) a paused
   * VM first (a normal ensure); otherwise a paused or missing VM answers `stopped` (pausing
   * without memory ended every process) and is left as it is.
   */
  const manage = async (
    h: SandboxHandle,
    op: "status" | "ensure" | "stop",
    name: string,
    signal: AbortSignal,
    o: { stdin?: Uint8Array; start?: boolean } = {},
  ): Promise<DeviceServiceStatus | typeof FILES_NEEDED> => {
    signal.throwIfAborted();
    if (o.stdin) test.onServiceManagerStdin?.(name, o.stdin.byteLength);
    const [cmd, ...args] = managerArgv(op, name) as [string, ...string[]];
    const t = o.start ? await attach(h.id, signal) : await targetIfRunning(h.id, signal);
    if (t === undefined) return stoppedService(name);
    if (o.start) {
      await ensureServiceUser(t, signal);
      await run(t, {
        user: SANDBOX_USER,
        cmd: "/bin/sh",
        args: ["-c", DOWNLOADS_DIR_SCRIPT, "capybara-downloads", SERVICE_DOWNLOADS_DIR],
        cwd: "/",
        maxOutputBytes: STDERR_ROOM,
        timeoutMs: 30_000,
        signal,
      });
    }
    let r: RunResult;
    try {
      // as the service user, never the sandbox user agent commands run as (plugins#210)
      r = await run(t, {
        user: SERVICE_USER,
        cmd,
        args,
        cwd: "/",
        ...(o.stdin && { stdin: o.stdin }),
        maxOutputBytes: 64 * 1024,
        timeoutMs: SERVICE_MANAGER_TIMEOUT_MS,
        signal,
      });
    } catch (e) {
      if (!o.start && pausedMeanwhile(e)) return stoppedService(name);
      // a VM whose template predates the service user (made on the first start): none can run
      if (!o.start && e instanceof Error && /invalid username/.test(e.message))
        return stoppedService(name);
      throw e;
    }
    if (r.aborted) throw abortReason(signal);
    const reply = {
      exitCode: r.exitCode,
      stdout: r.stdout.toString("utf8"),
      stderr: stderrOf(r),
      timedOut: r.timedOut,
    };
    if (op === "ensure" && isFilesNeeded(reply)) return FILES_NEEDED;
    return parseManagerReply(name, reply);
  };

  /** `manage` for the calls that never ask for files (status, stop, an `ifRunning` ensure). */
  const manageStatus = async (...a: Parameters<typeof manage>): Promise<DeviceServiceStatus> => {
    const s = await manage(...a);
    if (s === FILES_NEEDED) throw new Error(`device service ${a[2]}: unexpected files request`);
    return s;
  };

  /**
   * Makes what isolated services need on a VM whose template predates it (an E2B file system keeps
   * the template it was made from), as root, before every start: the service user, the state root
   * and the run root, both that user's and 0700. `/var/lib/capybara` and `/run` are root's, so
   * nothing the sandbox user planted can redirect them. A state root left from before (the sandbox
   * user's, readable by agent commands: a browser profile with its cookies) is removed, never
   * handed over: a person logs in again once.
   */
  const ensureServiceUser = async (t: EnvdTarget, signal: AbortSignal) => {
    const r = await run(t, {
      user: ROOT_USER,
      cmd: "/bin/sh",
      args: [
        "-c",
        SERVICE_SETUP_SCRIPT,
        "capybara-svc-setup",
        SERVICE_STATE_ROOT,
        SERVICE_RUN_ROOT,
      ],
      cwd: "/",
      maxOutputBytes: STDERR_ROOM,
      timeoutMs: 30_000,
      signal,
    });
    if (r.aborted) throw abortReason(signal);
    if (r.exitCode !== 0) {
      throw new Error(`device-e2b: cannot prepare the device service user: ${stderrOf(r)}`);
    }
  };

  /**
   * Starts the socket relay to the service's socket (`node -e <relay>`, inline: an E2B file
   * system keeps the template it was made from, which may predate the relay in the image) as an
   * envd process with stdin kept open: `SendInput` carries our framed messages, its stdout the
   * service's, its stderr the relay's `ready` or its reason. A paused VM is not resumed: the
   * service died with its processes. Closing kills the relay by pid (envd keeps a process
   * running when its stream is cut), which drops its connection to the service.
   */
  const openRelay = async (
    h: SandboxHandle,
    name: string,
    signal: AbortSignal,
    minSeconds?: number,
  ) => {
    signal.throwIfAborted();
    const [cmd, ...args] = relayArgv(name);
    const running = await targetIfRunning(h.id, signal);
    if (running === undefined) {
      throw new Error(`device service ${name} is not running: the instance is paused`);
    }
    // a running VM only has its timeout extended (a stream asks for a longer one)
    const t = minSeconds === undefined ? running : await attach(h.id, signal, minSeconds);
    const conn = new AbortController();
    let pid: number | undefined;
    let closing = false;
    // the relay's pid, once envd names it (undefined when its stream ends without one)
    let resolveStarted!: (p: number | undefined) => void;
    const started = new Promise<number | undefined>((res) => {
      resolveStarted = res;
    });
    let rejectPid!: (e: Error) => void;
    const closedBeforeStart = new Promise<never>((_, rej) => {
      rejectPid = rej;
    });
    closedBeforeStart.catch(() => undefined);
    const pidKnown = Promise.race([
      started.then((p) => {
        if (p === undefined) throw new Error(`device service ${name}: the relay did not start`);
        return p;
      }),
      closedBeforeStart,
    ]);
    pidKnown.catch(() => undefined);
    const killRelay = (p: number) =>
      void envdKill(t, p, AbortSignal.timeout(15_000)).catch(() => undefined);
    let chain: Promise<void> = Promise.resolve();
    const opened = relayStream(name, {
      // one SendInput per message, in order
      write: (bytes) => {
        const next = chain.then(async () => {
          const p = await pidKnown;
          await envdSendInput(t, p, bytes, conn.signal);
        });
        chain = next.catch(() => undefined);
        return next;
      },
      close: () => {
        if (closing) return;
        closing = true;
        rejectPid(new Error(`device service ${name}: the stream is closed`));
        if (pid !== undefined) {
          killRelay(pid);
          conn.abort();
          return;
        }
        // Not started yet: keep envd's stream until it names the process (cutting it first would
        // leave a relay nobody can name), bounded; the manager's stop sweeps any that escape.
        void Promise.race([
          started,
          new Promise<undefined>((r) => after(RELAY_PID_WAIT_MS, () => r(undefined))),
        ]).then((p) => {
          if (p !== undefined) killRelay(p);
          conn.abort();
        });
      },
    });
    const onAbort = () => opened.stream.close("aborted while opening");
    signal.addEventListener("abort", onAbort, { once: true });
    void opened.ready.then(
      () => signal.removeEventListener("abort", onAbort),
      () => signal.removeEventListener("abort", onAbort),
    );
    void envdStart(
      t,
      // the socket is the service user's alone
      SERVICE_USER,
      {
        cmd,
        args,
        envs: { PATH: systemPath },
        cwd: "/",
      },
      (e) => {
        if ("start" in e) {
          pid = e.start.pid;
          resolveStarted(pid);
          if (pid === undefined) opened.sink.ended("E2B started the relay without a pid");
        } else if ("data" in e) {
          if (e.data.stdout) opened.sink.stdout(Buffer.from(e.data.stdout, "base64"));
          if (e.data.stderr) opened.sink.stderr(Buffer.from(e.data.stderr, "base64"));
        }
      },
      conn.signal,
      true,
    ).then(
      () => {
        resolveStarted(undefined);
        opened.sink.ended();
      },
      (e: unknown) => {
        resolveStarted(undefined);
        opened.sink.ended(
          closing
            ? undefined
            : `the relay stream failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`,
        );
      },
    );
    return opened;
  };

  // ---------- 契约 ----------

  return {
    // no owner, nothing outside the sandbox, no private hosts (E2B's private ranges are its own
    // infrastructure), an allowlist through E2B's egress rules (allowOut + denyOut 0.0.0.0/0;
    // without domainAllowlist an allowlist degrades to no network: closed, never open)
    declarations: {
      owner: false,
      outsideSandbox: false,
      privateHosts: false,
      egressAllowlist: true,
      hostServices: false,
    },

    // The device report: what the sandbox is, no home, no limits of its own (the template fixes
    // cpu, memory and disk), and files can be reset. The revision names the plugin version, the
    // template and the instance.
    async report(device, signal): Promise<DeviceReport> {
      signal.throwIfAborted();
      const template = cfg.template || templateAlias(cfg.defaultImage);
      return {
        revision: `${cfg.version ?? "unversioned"}:${template}:${device.handle?.id ?? "none"}`,
        description: {
          en: "An E2B sandbox (microVM) whose files are kept by pausing it; the microVM is the sandbox. E2B's metadata service stays reachable (see README); private addresses are not.",
          zh: "E2B 沙箱（微型虚拟机），暂停时保留文件；虚拟机本身就是沙箱。E2B 元数据端点仍可达（见 README）；内网地址不可达。",
        },
        home: null,
        limits: [],
        reset: true,
      };
    },

    async createFileSystem({ name, limits, signal }) {
      signal.throwIfAborted();
      if (!NAME_RE.test(name)) throw new Error(`invalid sandbox name: ${name}`);
      checkLimits(limits);
      // The file system is made closed (no network): the rules of the first `create` set the
      // network of the running sandbox (README "Network policy"), so nothing is ever wider than
      // the rules the instance received.
      const policy: NetworkPolicy = { kind: "none" };
      // made before under this name (the kernel stopped before recording the handle): return it
      const [existing] = await idsByName(name, "running,paused", signal);
      if (existing !== undefined) {
        checkId(existing);
        // Discovery returns only the retained file system. Metadata cannot authorize a binding.
        return { id: existing };
      }
      const network = createNetworkOf(policy);
      const createFrom = (templateID: string) =>
        api.json<SandboxInfo>("POST", "/v2/sandboxes", {
          body: {
            templateID,
            metadata: { [METADATA_NAME]: name },
            timeout: cfg.timeoutSeconds,
            // paused rather than killed at the timeout, with the file system only (like
            // suspend): the files survive even when the kernel never gets to suspend
            autoPause: true,
            autoPauseMemory: false,
            // envd requires an access token (the e2b SDK's default); targetOf refuses without one
            secure: true,
            ...network,
          },
          signal,
        });
      const first = ensureTemplate();
      let r: Awaited<ReturnType<typeof createFrom>>;
      try {
        r = await createFrom(await untilAborted(first, signal));
      } catch (e) {
        // an existing alias whose build is not ready (another replica's build in flight, or a
        // failed one) answers 404: build it ourselves and poll until ready, then retry once
        if (cfg.template || !isE2BNotFound(e)) throw e;
        r = await createFrom(await untilAborted(ensureTemplate(first), signal));
      }
      if (!r.data?.sandboxID) throw new Error("E2B create sandbox returned no sandboxID");
      checkId(r.data.sandboxID);
      // the file system lives on as a paused sandbox until an instance connects it
      await pause(r.data.sandboxID, signal, false, false);
      await history.bind(r.data.sandboxID, name);
      return { id: r.data.sandboxID };
    },

    async destroyFileSystem(fs, signal) {
      signal.throwIfAborted();
      await kill(fs.id, signal);
    },

    async destroyFileSystemByName(name, signal) {
      for (const id of await idsByName(name, "running,paused", signal))
        await kill(id, signal, name);
    },

    async create({ name, rules, fileSystem, signal }) {
      signal.throwIfAborted();
      if (!NAME_RE.test(name)) throw new Error(`invalid sandbox name: ${name}`);
      checkRules(rules);
      // the instance is the file system's sandbox resumed: image and limits were fixed when the
      // file system was created (README "Template", "Network policy")
      try {
        await bindForCreate(fileSystem.id, name, signal);
        await connectWithRules(fileSystem.id, rules, signal);
      } catch (e) {
        if (e instanceof SandboxGoneError && isE2BNotFound(e.cause)) {
          throw new FileSystemGoneError(
            `E2B sandbox ${fileSystem.id} holding the device's files no longer exists`,
            { cause: e },
          );
        }
        throw e;
      }
      return { id: fileSystem.id };
    },

    async resume(h, { rules }, signal) {
      checkRules(rules);
      try {
        await connectWithRules(h.id, rules, signal);
      } catch (e) {
        if (
          e instanceof SandboxGoneError ||
          (e instanceof DeviceRequestNotSentError && e.cause instanceof SandboxGoneError)
        )
          return "gone";
        throw e;
      }
      return "resumed";
    },

    async suspend(h, signal) {
      signal.throwIfAborted();
      try {
        await requireActive(h.id, signal);
        await pause(h.id, signal, true);
      } catch (e) {
        if (!(e instanceof SandboxGoneError)) throw e;
      }
    },

    async destroy(h, signal) {
      // the instance goes, the files stay: the same pause as suspend
      signal.throwIfAborted();
      try {
        await requireActive(h.id, signal);
        await pause(h.id, signal, true);
      } catch (e) {
        if (!(e instanceof SandboxGoneError)) throw e;
      }
    },

    async destroyByName(name, signal) {
      for (const id of await idsByName(name, "running", signal)) {
        const b = await history.get(id);
        if (b?.device_name !== name) throw new Error("E2B device binding mismatch.");
        await pause(id, signal, true);
      }
    },

    exec: execCommand,

    startBackground: startCommand,

    backgroundStatus: (h, args, signal) => statusOf(h, args.tag, signal),

    backgroundTail: tailOf,

    kill: (h, args, signal) => killTags(h, args.tags, signal),

    /**
     * A device service: a process the manager starts detached in its own session as the service
     * user (`capybara-svc`, never the sandbox user: agent commands can neither read its state nor
     * reach its socket or process), keyed by its id, its state directory on the VM's disk (the
     * device's file system). Its network is the
     * VM's: E2B applies the egress rules to the whole VM and `update` changes them in place, so an
     * `ifRunning` ensure after an allowlist change has nothing to re-apply. Pausing (suspend,
     * destroy) ends it with every other process.
     */
    async ensureService(h, spec, opts, signal) {
      checkRules(opts.rules);
      if (spec.host) throw new SandboxScopeDeniedError("This instance cannot start host services.");
      checkRules(opts.rules);
      if (opts.ifRunning === true) {
        // never starts anything: a paused VM has no network to give rules to
        const order = await orderPolicy(h.id, opts.rules, signal);
        if ((await targetIfRunning(h.id, signal)) !== undefined) {
          await applyRules(h.id, opts.rules, signal, order);
        }
        return manageStatus(h, "ensure", spec.name, signal, {
          stdin: managerRequest(spec, { ifRunning: true }),
        });
      }
      // the service runs under the VM's network: the rules go in force before it starts
      await connectWithRules(h.id, opts.rules, signal);
      // digest first (R27): the files cross only when the state directory does not hold them
      const first = await manage(h, "ensure", spec.name, signal, {
        stdin: managerRequest(spec),
        start: true,
      });
      if (first !== FILES_NEEDED) return first;
      return manageStatus(h, "ensure", spec.name, signal, {
        stdin: managerRequest(spec, { withFiles: true }),
        start: true,
      });
    },

    async stopService(h, name, signal) {
      await manageStatus(h, "stop", name, signal);
    },

    async serviceStatus(h, name, signal) {
      return manageStatus(h, "status", name, signal);
    },

    async serviceRequest(h, name, body, opts) {
      opts.signal.throwIfAborted();
      const limit = AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)]);
      let opened: Awaited<ReturnType<typeof openRelay>>;
      try {
        opened = await openRelay(h, name, limit);
      } catch (e) {
        opts.signal.throwIfAborted();
        if (limit.aborted) {
          throw new Error(
            `device service ${name} did not answer within ${String(opts.timeoutMs)} ms`,
          );
        }
        throw e;
      }
      return relayRequest(name, opened, body, opts);
    },

    async openStream(h, target, signal) {
      const opened = await openRelay(h, target.service, signal, STREAM_TIMEOUT_SECONDS);
      try {
        await opened.ready;
        signal.throwIfAborted();
        await opened.stream.send(new TextEncoder().encode(JSON.stringify({ kind: "stream" })));
      } catch (e) {
        opened.stream.close("open failed");
        signal.throwIfAborted();
        throw e;
      }
      return opened.stream;
    },

    async readFile(h, { path, maxBytes, rules }, signal) {
      signal.throwIfAborted();
      checkPath(path);
      checkRules(rules);
      const t = await connectWithRules(h.id, rules, signal);
      const want = maxBytes + 1;
      const r = await fileOp(
        t,
        {
          user: SANDBOX_USER,
          args: ["-c", READ_SCRIPT, "capybara-read", path, String(want)],
          maxOutputBytes: want + STDERR_ROOM,
        },
        signal,
      );
      if (r.exitCode === 3 || r.exitCode === 4) return null;
      if (r.exitCode !== 0) throw new Error(`cannot read ${path}: ${stderrOf(r)}`);
      const truncated = r.stdout.byteLength > maxBytes;
      const data = truncated ? r.stdout.subarray(0, maxBytes) : r.stdout;
      return { data: new Uint8Array(data), truncated };
    },

    async writeFile(h, { path, bytes: data, rules }, signal) {
      signal.throwIfAborted();
      checkPath(path);
      if (rules.writeRoots !== "instance")
        throw new SandboxScopeDeniedError("E2B cannot confine writes to a directory.");
      checkRules(rules);
      const t = await connectWithRules(h.id, rules, signal);
      // envd 上传以 root 打开目标（跟随符号链接）：只传到 root 专用的中转目录，再在沙箱里搬
      const staging = `${UPLOAD_DIR}/${randomUUID()}`;
      await envdUpload(t, staging, ROOT_USER, data, signal);
      const skills = path === "/skills" || path.startsWith("/skills/");
      const r = await fileOp(
        t,
        {
          user: ROOT_USER,
          args: [
            "-c",
            skills ? SKILLS_WRITE_SCRIPT : USER_WRITE_SCRIPT,
            "capybara-write",
            path,
            staging,
          ],
          maxOutputBytes: STDERR_ROOM,
        },
        signal,
      );
      if (r.exitCode !== 0) throw new Error(`cannot write ${path}: ${stderrOf(r)}`);
    },

    async stat(h, { path, rules }, signal) {
      signal.throwIfAborted();
      checkPath(path);
      checkRules(rules);
      const t = await connectWithRules(h.id, rules, signal);
      const r = await fileOp(
        t,
        {
          user: SANDBOX_USER,
          args: ["-c", STAT_SCRIPT, "capybara-stat", path],
          maxOutputBytes: STDERR_ROOM,
        },
        signal,
      );
      if (r.exitCode === 3) return null;
      const m = r.stdout.toString("utf8").match(/^(\d+) (file|directory)\n?$/);
      if (r.exitCode !== 0 || !m) throw new Error(`cannot stat ${path}: ${stderrOf(r)}`);
      return { size: Number(m[1]), isDir: m[2] === "directory" };
    },

    // the sandbox's workspace is the whole area a cloud device offers (core spec 2026-11-14 §4.2):
    // the microVM is the sandbox, and the kernel scopes a cloud device's projects to it
    async list(h, path, opts) {
      opts.signal.throwIfAborted();
      const p = checkListPath(path);
      const r = await listOp(h.id, "list", p, listLimit(opts.limit), opts.signal);
      return finishList(p, r, NO_PYTHON);
    },

    async scan(h, base, opts) {
      opts.signal.throwIfAborted();
      const b = checkListPath(base);
      const r = await listOp(h.id, "scan", b, 0, opts.signal);
      return finishScan(b, r, NO_PYTHON);
    },
  };
}

/** Go `syscall.Signal.String()`（envd 结束事件的 `status` 形如 `signal: killed`）→ 信号编号。 */
const SIGNALS: Readonly<Record<string, number>> = {
  hangup: 1,
  interrupt: 2,
  quit: 3,
  "illegal instruction": 4,
  "trace/breakpoint trap": 5,
  aborted: 6,
  "bus error": 7,
  "floating point exception": 8,
  killed: 9,
  "user defined signal 1": 10,
  "segmentation fault": 11,
  "user defined signal 2": 12,
  "broken pipe": 13,
  "alarm clock": 14,
  terminated: 15,
};

/**
 * envd 结束事件 → 退出码：正常退出取 `exitCode`（proto3 JSON 省略 0）；被信号结束（`exited` 为 false，不是我们
 * 超时 / 中止杀的）按 shell 惯例给 128 + 信号编号（如 OOM 的 SIGKILL → 137）；认不出信号时给 null（内核据此
 * 告诉模型「命令没跑完、结果可能不完整」）。
 */
export function exitCodeOf(end: {
  exitCode?: number;
  exited?: boolean;
  status?: string;
}): number | null {
  const status = end.status ?? "";
  if (end.exited === true || status.startsWith("exit status ")) return end.exitCode ?? 0;
  const m = /^signal: (.+?)(?: \(core dumped\))?$/.exec(status);
  const n = m ? SIGNALS[m[1] as string] : undefined;
  return n !== undefined ? 128 + n : null;
}

/**
 * 解码命令输出。被截断时先退回到完整的 UTF-8 字符边界（截断点落在多字节字符中间时丢掉残缺的尾巴），
 * 不在末尾留下替换字符。
 */
export function decodeOutput(buf: Buffer, truncated: boolean): string {
  let end = buf.byteLength;
  if (truncated) {
    for (let i = end - 1; i >= 0 && i >= end - 4; i--) {
      const b = buf[i] as number;
      if ((b & 0xc0) === 0x80) continue;
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
      if (end - i < need) end = i;
      break;
    }
  }
  return buf.subarray(0, end).toString("utf8");
}

function checkLimits(l: SandboxLimits): void {
  if (!(l.cpu > 0) || !(l.memoryMb > 0) || !(l.diskMb > 0)) {
    throw new Error("sandbox limits cpu, memoryMb and diskMb must be positive");
  }
}
