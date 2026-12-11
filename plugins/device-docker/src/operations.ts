import {
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  EXEC_NETWORK_REPORT_MAX,
  type ExecNetworkReport,
  type ExecStatus,
  type ExecTail,
  SANDBOX_TAG_RE,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";

/*
 * The scripts and parsers behind the tagged commands of `device-provider@2` (core spec
 * 2026-12-06 §6.4): foreground and background commands, their status, tail and kill.
 *
 * A command is the exec wrapper (provider.ts `execArgv`) under a control path
 * `/tmp/.capybara-exec-<tag>-<uuid>`, run as the sandbox user by `docker exec`. A foreground command
 * keeps the exec attached. A background command runs under a small supervisor (BACKGROUND_SCRIPT)
 * that the exec only starts: it outlives the exec's connection, spools the command's output as
 * framed chunks and records its exit code, all under `/tmp/.capybara-bg/<tag>.*` (tmpfs: the
 * spool and exit code end with the container). That a tag ran at all is recorded by the egress
 * proxy on the instance's config volume (egress-proxy/proxy.mjs `registerTag`), which outlives a
 * suspend: `backgroundStatus` of a tag whose container restarted answers `exited` without a code.
 * Nothing here runs as root: the records are the sandbox's own, like the commands.
 */

/**
 * The directory of the background spools, exit records and supervisor pids: the device's own
 * volume (`<name>-bg`), so the records live as long as the file system, across suspend and resume.
 */
export const BACKGROUND_DIR = "/var/lib/capybara/bg";

/**
 * The newest finished background commands whose output spool a start keeps; older spools are
 * removed (their `tail` then answers empty). The exit records, start markers and pids are a few
 * bytes each and are never removed: a tag's record lives as long as the device.
 */
export const BACKGROUND_KEEP = 64;

/** The most hosts one `network` report lists, as the SDK bounds it. */
export const NETWORK_REPORT_MAX = EXEC_NETWORK_REPORT_MAX;

/**
 * Kills the process tree under a session leader `k <pid>`: first the leader's direct children by
 * process group (`timeout` makes its own group), then its own group and session.
 */
export const KILL_TREE =
  'k() { for t in $(pgrep -P "$1"); do kill -9 -"$t" 2>/dev/null; done; ' +
  'kill -9 -"$1" 2>/dev/null; pkill -9 -s "$1" 2>/dev/null; }; ';

/**
 * The forced pass `x <pattern>` over every exec whose command line matches: each match is stopped
 * (SIGSTOP) before any is killed, then its tree is killed as above. The exec's own process is the
 * outer `setsid -w` (a session leader, so setsid forks the wrapper and waits): were the wrapper
 * killed first, that parent would wake and exit with the signal number (9) as an ordinary exit
 * code, and the result would read as a command that failed rather than one that was killed
 * (plugins#184). Stopped, it cannot run until its own SIGKILL ends it, whatever order the matches
 * come in.
 */
export const KILL_MATCHES =
  'x() { qs=$(pgrep -f -- "$1"); [ -n "$qs" ] || return 0; kill -STOP $qs 2>/dev/null; ' +
  'for q in $qs; do k "$q"; kill -9 "$q" 2>/dev/null; done; }; ';

/** The shape of the uuid that ends a control path. */
const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * Kills the running commands of the tags that are the script's arguments (`kill`): their control
 * paths are `/tmp/.capybara-exec-<tag>-<uuid>`, so the wrapper's command line matches
 * `capybara-exec /tmp/[.]capybara-exec-<tag>-<uuid> ` with the uuid's exact shape: a tag that is a
 * prefix of another (`ab` of `ab-cd`) never matches the other's commands. Other tags keep running.
 * Prints the tags that were running (one per line) and returns when the supervisors of the killed
 * background commands have ended too (at most two seconds), so a status asked right after reads
 * `exited`. Tags are checked against `SANDBOX_TAG_RE` before they get here.
 */
export const KILL_TAGS_SCRIPT =
  `${KILL_TREE}${KILL_MATCHES}u='${UUID_RE}'; ` +
  'for t in "$@"; do if pgrep -f -- "capybara-exec /tmp/[.]capybara-exec-$t-$u( |\\$)" >/dev/null; ' +
  'then echo "$t"; fi; done; ' +
  'w=$(printf "%s|" "$@" | sed "s/|$//"); ' +
  'x "capybara-exec /tmp/[.]capybara-exec-($w)-$u( |\\$)"; ' +
  'for t in "$@"; do p=$(cat "' +
  BACKGROUND_DIR +
  '/run/$t.pid" 2>/dev/null); [ -n "$p" ] || continue; i=0; ' +
  'while [ -d "/proc/$p" ] && ! grep -q "^State:.Z" "/proc/$p/status" 2>/dev/null && [ $i -lt 40 ]; ' +
  "do sleep 0.05; i=$((i+1)); done; done; exit 0";

/**
 * The background supervisor and its readers, one standard-library python3 program run as
 * `/usr/bin/python3 -I -c <this> <op>` with one JSON request line on stdin (the exec's stdin is not closed: one line is read); every op prints one JSON
 * line.
 *
 * - `launch` `{ tag, argv, maxOut }`: detaches (a double fork with `setsid`, stdio on /dev/null)
 *   a supervisor that runs `argv` (the exec wrapper) with the inherited environment and working
 *   directory, pumps its stdout and stderr into `<tag>.spool` as frames (`O` or `E`, a big-endian
 *   32-bit length, the bytes), keeps at most `maxOut` bytes of output (`<tag>.trunc` marks that
 *   more was dropped) and writes `<tag>.exit` last: `{ code }`, null when a signal ended it. A tag
 *   launches once: the exclusive `<tag>.start` marker makes a second launch (a repeated start, a
 *   start retried after the first replica died) a no-op. Older finished spools beyond
 *   `BACKGROUND_KEEP` are removed first (their exit records stay). Prints `{ ok, launch }`
 *   with `launch` `started` or `already`.
 * - `status` `{ tag }`: `{ state: "exited", code }` when the exit record exists, `running` while
 *   the wrapper or the supervisor lives (found in /proc), else `{ state: "none", launched }`
 *   (`launched`: the start marker exists, so a supervisor was meant to run).
 * - `tail` `{ tag, from, max }`: the window of the retained output starting at combined byte
 *   `from`, at most `max` bytes, ending before a UTF-8 character that would be split inside either
 *   stream: `{ stdout, stderr, next, truncated }`.
 */
export const BACKGROUND_SCRIPT = `
import json, os, re, selectors, struct, subprocess, sys, time

D = ${JSON.stringify(BACKGROUND_DIR)}
KEEP = ${BACKGROUND_KEEP}
UUID = ${JSON.stringify(UUID_RE)}
S = os.path.join(D, "spool")  # output spools: bounded, so listing them stays cheap
R = os.path.join(D, "run")  # pids of running supervisors: only the commands that run


def path(tag, ext):
    if ext in (".spool", ".trunc"):
        return os.path.join(S, tag + ext)
    if ext == ".pid":
        return os.path.join(R, tag + ext)
    return os.path.join(D, tag + ext)


def prune():
    # only the output spools are listed (the directory holds just those, a bounded few), and only a
    # spool beyond the newest KEEP is looked into: removed when its command has finished
    try:
        spools = [n for n in os.listdir(S) if n.endswith(".spool")]
    except OSError:
        return
    if len(spools) <= KEEP:
        return
    spools.sort(key=lambda n: os.stat(os.path.join(S, n)).st_mtime)
    for n in spools[: len(spools) - KEEP]:
        tag = n[: -len(".spool")]
        if not os.path.exists(path(tag, ".exit")):
            continue  # still running
        for ext in (".spool", ".trunc"):
            try:
                os.unlink(path(tag, ext))
            except OSError:
                pass  # only the output goes: the exit record and the markers stay


def supervise(req):
    tag = req["tag"]
    cap = req["maxOut"]
    os.makedirs(S, mode=0o700, exist_ok=True)
    os.makedirs(R, mode=0o700, exist_ok=True)
    with open(path(tag, ".pid"), "w") as f:
        f.write(str(os.getpid()))
    proc = subprocess.Popen(
        req["argv"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    sel = selectors.DefaultSelector()
    sel.register(proc.stdout, selectors.EVENT_READ, b"O")
    sel.register(proc.stderr, selectors.EVENT_READ, b"E")
    used = 0
    dropped = False
    with open(path(tag, ".spool"), "ab", buffering=0) as spool:
        while sel.get_map():
            for key, _ in sel.select():
                data = os.read(key.fileobj.fileno(), 65536)
                if not data:
                    sel.unregister(key.fileobj)
                    continue
                room = cap - used
                if len(data) > room:
                    dropped = True
                    data = data[: max(room, 0)]
                if not data:
                    continue
                used += len(data)
                spool.write(key.data + struct.pack(">I", len(data)) + data)
    code = proc.wait()
    if dropped:
        open(path(tag, ".trunc"), "w").close()
    tmp = path(tag, ".exit.tmp")
    with open(tmp, "w") as f:
        json.dump({"code": code if code >= 0 else None}, f)
    os.rename(tmp, path(tag, ".exit"))
    try:
        os.unlink(path(tag, ".pid"))  # no longer running: the exit record says how it ended
    except OSError:
        pass


def launch(req):
    os.makedirs(D, mode=0o700, exist_ok=True)
    # one launch per tag, whoever asks and however often: the marker is created exclusively. A
    # marker whose supervisor never wrote its pid (the launcher died in between) is stale after
    # 30 seconds and the launch is taken again.
    marker = path(req["tag"], ".start")
    for attempt in (1, 2):
        try:
            os.close(os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
            break
        except FileExistsError:
            try:
                fresh = time.time() - os.stat(marker).st_mtime < 30
            except OSError:
                fresh = False
            if attempt == 2 or fresh or os.path.exists(path(req["tag"], ".pid")) or os.path.exists(path(req["tag"], ".exit")):
                return "already"
            try:
                os.unlink(marker)
            except OSError:
                pass
    prune()
    if os.fork() != 0:
        return "started"
    os.setsid()
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    if os.fork() != 0:
        os._exit(0)
    try:
        supervise(req)
    finally:
        os._exit(0)


def wrapper_alive(tag):
    pat = re.compile("^/tmp/\\\\.capybara-exec-" + re.escape(tag) + "-" + UUID + "$")
    try:
        pids = os.listdir("/proc")
    except OSError:
        return False
    for pid in pids:
        if not pid.isdigit():
            continue
        try:
            with open("/proc/" + pid + "/cmdline", "rb") as f:
                argv = f.read().split(b"\\0")
        except OSError:
            continue
        for i in range(len(argv) - 1):
            if argv[i] == b"capybara-exec" and pat.match(argv[i + 1].decode("latin1")):
                return True
    return False


def supervisor_alive(tag):
    try:
        with open(path(tag, ".pid")) as f:
            pid = f.read().strip()
        with open("/proc/" + pid + "/cmdline", "rb") as f:
            if b".capybara-bg" not in f.read():
                return False
        with open("/proc/" + pid + "/status") as f:
            return "State:\\tZ" not in f.read()
    except (OSError, ValueError):
        return False


def status(req):
    tag = req["tag"]
    try:
        with open(path(tag, ".exit")) as f:
            return {"state": "exited", "code": json.load(f)["code"]}
    except (OSError, ValueError, KeyError):
        pass
    if wrapper_alive(tag) or supervisor_alive(tag):
        return {"state": "running"}
    return {"state": "none", "launched": os.path.exists(path(tag, ".start")) or os.path.exists(path(tag, ".ran"))}


def incomplete(b):
    n = len(b)
    for back in range(1, min(4, n) + 1):
        c = b[n - back]
        if c & 0xC0 == 0x80:
            continue
        need = 1 if c < 0x80 else 2 if c >> 5 == 6 else 3 if c >> 4 == 14 else 4 if c >> 3 == 30 else 1
        return n - back if back < need else n
    return n


def tail(req):
    tag, frm, mx = req["tag"], req["from"], req["max"]
    empty = {"stdout": "", "stderr": "", "next": frm, "truncated": False}
    try:
        with open(path(tag, ".spool"), "rb") as f:
            data = f.read()
    except OSError:
        return empty
    frames = []
    i = off = 0
    while i + 5 <= len(data):
        n = min(struct.unpack(">I", data[i + 1 : i + 5])[0], len(data) - i - 5)
        if n <= 0:
            break
        frames.append((off, data[i : i + 1], data[i + 5 : i + 5 + n]))
        off += n
        i += 5 + n
    total = off
    if frm >= total:
        return empty
    end = min(total, frm + mx)
    seg = {b"O": [], b"E": []}
    for o, kind, b in frames:
        s, e = max(frm, o), min(end, o + len(b))
        if s < e:
            seg[kind].append((s, b[s - o : e - o]))
    cut = end
    for kind, parts in seg.items():
        joined = b"".join(p for _, p in parts)
        at = incomplete(joined)
        if at < len(joined):
            pos = 0
            for s, p in parts:
                if at < pos + len(p):
                    cut = min(cut, s + (at - pos))
                    break
                pos += len(p)
    if cut > frm:
        end = cut
    out = {b"O": b"", b"E": b""}
    for kind, parts in seg.items():
        for s, p in parts:
            if s < end:
                out[kind] += p[: end - s]
    return {
        "stdout": out[b"O"].decode("utf-8", "replace"),
        "stderr": out[b"E"].decode("utf-8", "replace"),
        "next": end,
        "truncated": end >= total and os.path.exists(path(tag, ".trunc")),
    }


req = json.loads(sys.stdin.readline() or "{}")
op = sys.argv[1]
result = {"launch": launch, "status": status, "tail": tail}[op](req)
print(json.dumps({"ok": True, "launch": result} if op == "launch" else result))
`;

/** The status script's answer ({@link BACKGROUND_SCRIPT} `status`). */
export type StatusAnswer =
  | { state: "running" }
  | { state: "exited"; code: number | null }
  | { state: "none"; launched: boolean };

function lastJsonLine(stdout: string, what: string): unknown {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`device-docker: the sandbox's ${what} script gave no valid answer`);
  }
}

/** Reads the status script's answer; throws on anything else. */
export function parseStatusAnswer(stdout: string): StatusAnswer {
  const v = lastJsonLine(stdout, "status") as Record<string, unknown> | null;
  if (v?.state === "running") return { state: "running" };
  if (v?.state === "none") return { state: "none", launched: v.launched === true };
  if (v?.state === "exited") {
    const code = v.code;
    if (code === null || (typeof code === "number" && Number.isSafeInteger(code))) {
      return { state: "exited", code };
    }
  }
  throw new Error("device-docker: the sandbox's status script gave an unreadable answer");
}

/** Reads the tail script's answer; throws on anything else. */
export function parseTailAnswer(stdout: string): ExecTail {
  const v = lastJsonLine(stdout, "tail") as Record<string, unknown> | null;
  if (
    typeof v?.stdout === "string" &&
    typeof v.stderr === "string" &&
    typeof v.next === "number" &&
    Number.isSafeInteger(v.next) &&
    typeof v.truncated === "boolean"
  ) {
    return { stdout: v.stdout, stderr: v.stderr, nextByte: v.next, truncated: v.truncated };
  }
  throw new Error("device-docker: the sandbox's tail script gave an unreadable answer");
}

/** The tags a kill script printed, restricted to the tags asked for. */
export function parseKilled(stdout: string, asked: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (asked.includes(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * The status of a tag from what the sandbox and the egress proxy know. `answer` is the status
 * script's, `known` whether the proxy has the tag's record (it ran on this instance).
 */
export function execStatus(
  answer: StatusAnswer,
  known: boolean,
  network?: ExecNetworkReport,
): ExecStatus {
  const net = network === undefined ? {} : { network };
  if (answer.state === "running") return { state: "running", ...net };
  if (answer.state === "exited") return { state: "exited", exitCode: answer.code, ...net };
  return known ? { state: "exited", exitCode: null, ...net } : { state: "unknown" };
}

/**
 * The private hosts a command was refused and reached, from the egress proxy's report (the control
 * reply's `asks` and `privateAccess`): deduplicated, only entries the SDK accepts as private hosts,
 * at most {@link NETWORK_REPORT_MAX} each. Undefined when there is nothing to report.
 */
export function networkReport(reply: unknown): ExecNetworkReport | undefined {
  if (typeof reply !== "object" || reply === null) return undefined;
  const list = (v: unknown): string[] => {
    if (!Array.isArray(v)) return [];
    const out = new Set<string>();
    for (const h of v) {
      if (typeof h === "string" && validatePrivateHost(h).length === 0) out.add(h);
      if (out.size >= NETWORK_REPORT_MAX) break;
    }
    return [...out];
  };
  const r = reply as Record<string, unknown>;
  const asks = list(r.asks);
  const privateAccess = list(r.privateAccess);
  if (asks.length === 0 && privateAccess.length === 0) return undefined;
  return { asks, privateAccess };
}

/** Throws unless `s` is a tag the kernel may name ({@link SANDBOX_TAG_RE}). */
export function checkTag(s: string): void {
  if (!SANDBOX_TAG_RE.test(s)) throw new Error("invalid sandbox tag");
}

/** The largest window one `backgroundTail` returns (the SDK's bound). */
export const TAIL_MAX_BYTES = DEVICE_BACKGROUND_TAIL_MAX_BYTES;
