import {
  DEVICE_BACKGROUND_TAIL_MAX_BYTES,
  type ExecStatus,
  type ExecTail,
  SANDBOX_TAG_RE,
} from "@capybara-hq/plugin-sdk";

/*
 * The scripts and parsers behind the tagged commands of `device-provider@2` (core spec
 * 2026-12-06 §6.4): background commands, their status and tail. (Kill is in provider.ts, with the
 * exec wrapper it matches.)
 *
 * A command is the exec wrapper (provider.ts `execArgs`) under a control path
 * `/tmp/.capybara-exec-<tag>-<uuid>`, run as the sandbox user through envd. A foreground command
 * keeps the envd stream open. A background command runs under a small supervisor
 * (BACKGROUND_SCRIPT) that the envd call only starts: it outlives the call's connection, spools
 * the command's output as framed chunks and records its exit code, all under
 * `/var/lib/capybara/bg/<tag>.*`. The VM's disk survives a pause (the files stay; every process
 * ends), so the spool and the exit record outlive a suspend; a command killed by the pause has no
 * exit record and reads `exited` without a code. The wrapper leaves a `.ran` marker. Admission
 * and cancellation are recorded separately by the provider in the plugin database.
 */

/**
 * The directory of the background spools, exit records, start markers and the `.ran` markers of
 * every command: on the VM's disk (a pause without memory keeps the disk and ends every process),
 * owned by the sandbox user. The published image creates it; a template of your own must too
 * (README "Template"), or the provider creates it as root on the first background start.
 */
export const BACKGROUND_DIR = "/var/lib/capybara/bg";

/**
 * The newest finished background commands whose output spool a start keeps; older spools are
 * removed (their `tail` then answers empty). The exit records, start markers and `.ran` markers
 * are a few bytes each and are never removed: a tag's record lives as long as the VM.
 */
export const BACKGROUND_KEEP = 64;

/** The shape of the uuid that ends a control path. */
export const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * The background supervisor and its readers, one standard-library python3 program run as
 * `/usr/bin/python3 -I -c <this> <op>` with one JSON request (the request is the third argument; stdin carries it only when there is none); every op prints one JSON
 * line.
 *
 * - `launch` `{ tag, argv, maxOut, timeoutMs, stopDir }`: detaches (a double fork with `setsid`, stdio on /dev/null)
 *   a supervisor that runs `argv` (the exec wrapper) with the inherited environment and working
 *   directory, pumps its stdout and stderr into `<tag>.spool` as frames (`O` or `E`, a big-endian
 *   32-bit length, the bytes), keeps at most `maxOut` bytes of output (`<tag>.trunc` marks that
 *   more was dropped) and writes `<tag>.exit` last: `{ code, timedOut? }`, with null code after a signal. Older
 *   finished spools beyond `BACKGROUND_KEEP` are removed first. Prints `{ ok: true }`.
 * - `status` `{ tag }`: `{ state: "exited", code, timedOut? }` when the exit record exists, `running` while
 *   the wrapper or the supervisor lives (found in /proc), else `{ state: "none", ran }`: `ran`
 *   says whether a `.ran` or a start marker of the tag exists. `launch` answers `started` or
 *   `already` (a tag launches once: an exclusive start marker) with `startedAt`.
 * - `tail` `{ tag, from, max }`: the window of the retained output starting at combined byte
 *   `from`, at most `max` bytes, ending before a UTF-8 character that would be split inside either
 *   stream: `{ stdout, stderr, next, truncated }`.
 */
/** The background script for the records directory `dir` (tests use another one). */
export const backgroundScript = (dir: string = BACKGROUND_DIR): string => `
import datetime, fcntl, json, os, re, selectors, signal, socket, struct, subprocess, sys, time

D = ${JSON.stringify(dir)}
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
    def mtime(name):
        try:
            return os.stat(os.path.join(S, name)).st_mtime
        except FileNotFoundError:
            return 0
    spools.sort(key=mtime)
    for n in spools[: len(spools) - KEEP]:
        tag = n[: -len(".spool")]
        if not os.path.exists(path(tag, ".exit")):
            continue  # still running
        try:
            with open(path(tag, ".retain")) as f:
                if int(f.read()) > time.time() * 1000:
                    continue
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            continue  # missing proof of expiry
        for ext in (".spool", ".trunc", ".retain"):
            try:
                os.unlink(path(tag, ext))
            except OSError:
                pass  # only the output goes: the exit record and the markers stay


def durable(tag, ext, text):
    tmp = path(tag, ext + ".tmp")
    with open(tmp, "x") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path(tag, ext))
    d = os.open(D, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(d)
    finally:
        os.close(d)


def artifact(req):
    bg = req.get("background")
    if not bg:
        return None
    if bg["retainUntilMs"] <= time.time() * 1000:
        raise ValueError("Background retention has expired")
    parts = bg["outputPath"].split("/")
    if parts[0] or any(p in ("", ".", "..") for p in parts[1:]):
        raise ValueError("Invalid managed output path")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    # The first component is a root-owned mount (or its system alias). Never follow
    # links placed by a command within that mount, or truncate an existing file.
    if len(parts) < 3:
        raise ValueError("Output must be inside a device mount")
    d = os.open(os.path.realpath("/" + parts[1]), flags)
    try:
        for part in parts[2:-1]:
            try:
                os.mkdir(part, 0o700, dir_fd=d)
            except FileExistsError:
                pass
            child = os.open(part, flags, dir_fd=d)
            os.close(d)
            d = child
        fd = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=d)
    finally:
        os.close(d)
    durable(req["tag"], ".retain", str(bg["retainUntilMs"]))
    return os.fdopen(fd, "wb", buffering=0)


def drain():
    # Only signal direct children. They cannot be reaped or have their pid
    # reused between discovery and kill. Repeat for each new generation adopted.
    while True:
        try:
            if os.waitpid(-1, os.WNOHANG)[0]:
                continue
        except ChildProcessError:
            return
        for pid in os.listdir("/proc"):
            if not pid.isdigit():
                continue
            try:
                with open("/proc/" + pid + "/stat", "rb") as f:
                    parent = f.read().rsplit(b")", 1)[1].split()[1]
                if int(parent) == os.getpid():
                    os.kill(int(pid), signal.SIGKILL)
            except (FileNotFoundError, ProcessLookupError):
                pass
        time.sleep(0.01)


def supervise(req, ready, lock, launcher):
    tag = req["tag"]
    cap = req["maxOut"]
    os.makedirs(S, mode=0o700, exist_ok=True)
    os.makedirs(R, mode=0o700, exist_ok=True)
    with open(path(tag, ".pid"), "w") as f:
        f.write(str(os.getpid()))
    # The VM supervisor owns the command deadline. The shell's longer
    # timeout remains a backstop if this supervisor goes away.
    linux = sys.platform == "linux"
    if linux:
        import ctypes
        if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
            raise RuntimeError("Cannot supervise the command's process tree")
    out = artifact(req)
    argv = req["argv"]
    result = sender = None
    if req.get("wrapper"):
        argv = [*argv, str(os.getpid()), *launcher]
        # A single datagram records the command result before the wrapper's
        # cleanup. The wrapper can finish its sweep even if the reader dies.
        result, sender = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
    deadline = time.monotonic() + req["timeoutMs"] / 1000 if "timeoutMs" in req else None
    proc = subprocess.Popen(
        argv, stdin=sender if sender is not None else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        start_new_session=not linux
    )
    if sender is not None:
        sender.close()
    durable(tag, ".launched", datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"))
    os.close(lock)
    try:
        os.write(ready, b"1")
    except BrokenPipeError:
        pass  # caller disappeared, keep collecting the already running command
    os.close(ready)
    sel = selectors.DefaultSelector()
    sel.register(proc.stdout, selectors.EVENT_READ, b"O")
    sel.register(proc.stderr, selectors.EVENT_READ, b"E")
    used = 0
    dropped = False
    timed_out = False
    with open(path(tag, ".spool"), "ab", buffering=0) as spool:
        while sel.get_map() or proc.poll() is None:
            remaining = None if deadline is None else deadline - time.monotonic()
            if remaining is not None and remaining <= 0:
                deadline = None
                # The pipes may still be held by descendants of a completed
                # command. Only a live wrapper killed here proves a timeout.
                if proc.poll() is None:
                    if linux:
                        proc.kill()
                    else:
                        # The offline fake uses a private session on macOS.
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                    timed_out = proc.wait() == -signal.SIGKILL
                if linux:
                    drain()
                continue
            if not sel.get_map():
                try:
                    proc.wait(timeout=remaining)
                except subprocess.TimeoutExpired:
                    pass
                continue
            for key, _ in sel.select(remaining):
                data = os.read(key.fileobj.fileno(), 65536)
                if not data:
                    sel.unregister(key.fileobj)
                    continue
                # The managed artifact holds both complete streams. Only tail reads
                # are bounded and marked truncated when the spool reaches its cap.
                if out is not None:
                    view = memoryview(data)
                    while view:
                        written = out.write(view)
                        if not written:
                            raise OSError("Could not write managed output")
                        view = view[written:]
                room = cap - used
                if len(data) > room:
                    dropped = True
                    data = data[: max(room, 0)]
                if not data:
                    continue
                used += len(data)
                spool.write(key.data + struct.pack(">I", len(data)) + data)
    if out is not None:
        os.fsync(out.fileno())
        out.close()
    code = proc.wait()
    if timed_out and result is not None:
        # A killed sweep is not a command timeout. Only publish the earlier
        # result after draining the process tree and both output pipes.
        result.setblocking(False)
        try:
            code = int(result.recv(4))
            timed_out = False
        except (BlockingIOError, ConnectionResetError):
            # An empty datagram socket after writer exit on Linux and Darwin.
            pass
    if dropped:
        open(path(tag, ".trunc"), "w").close()
    record = {"code": code if code >= 0 else None}
    if timed_out and not os.path.exists(os.path.join(req["stopDir"], tag)):
        record["timedOut"] = True
    durable(tag, ".exit", json.dumps(record))
    try:
        os.unlink(path(tag, ".pid"))  # no longer running: the exit record says how it ended
    except OSError:
        pass


def launch(req):
    os.makedirs(D, mode=0o700, exist_ok=True)
    tag = req["tag"]
    # The child inherits the exclusive lock and publishes proof only after Popen.
    # An unconfirmed marker is uncertain forever, never success or a second launch.
    try:
        lock = os.open(path(tag, ".start"), os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        lock = os.open(path(tag, ".start"), os.O_RDONLY | os.O_NOFOLLOW)
        fcntl.flock(lock, fcntl.LOCK_SH)
        with open(path(tag, ".launched")) as f:
            return {"launch": "already", "startedAt": f.read()}
    fcntl.flock(lock, fcntl.LOCK_EX)
    os.write(lock, b"1")
    os.fsync(lock)
    parent = os.open(D, os.O_RDONLY | os.O_DIRECTORY)
    os.fsync(parent)
    os.close(parent)
    prune()
    # A fast command can finish while the parent is still awaiting its launch
    # receipt. Identify that one process for the wrapper's local cleanup only.
    launcher = ()
    if req.get("wrapper") and sys.platform == "linux":
        with open("/proc/self/stat", "rb") as f:
            launcher = (str(os.getpid()), f.read().rsplit(b")", 1)[1].split()[19].decode())
    rd, wr = os.pipe()
    if os.fork() != 0:
        os.close(wr)
        os.close(lock)
        if os.read(rd, 1) != b"1":
            raise RuntimeError("Background launch was not confirmed")
        with open(path(tag, ".launched")) as f:
            return {"launch": "started", "startedAt": f.read()}
    os.close(rd)
    os.setsid()
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    if os.fork() != 0:
        os._exit(0)
    try:
        supervise(req, wr, lock, launcher)
    finally:
        try:
            os.unlink(path(tag, ".pid"))
        except OSError:
            pass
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
            cmdline = f.read()
            if b"def supervise(req," not in cmdline or tag.encode() not in cmdline:
                return False
        with open("/proc/" + pid + "/status") as f:
            return "State:\\tZ" not in f.read()
    except (OSError, ValueError):
        return False


def ran(tag):
    return os.path.exists(path(tag, ".ran"))


def status(req):
    tag = req["tag"]
    try:
        with open(path(tag, ".exit")) as f:
            record = json.load(f)
            return {"state": "exited", "code": record["code"],
                    **({"timedOut": record["timedOut"]} if "timedOut" in record else {})}
    except (OSError, ValueError, KeyError):
        pass
    if os.path.exists(path(tag, ".start")) and not os.path.exists(path(tag, ".launched")):
        return {"state": "running"}
    if wrapper_alive(tag) or supervisor_alive(tag):
        return {"state": "running"}
    return {"state": "none", "ran": ran(tag) or os.path.exists(path(tag, ".start"))}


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


req = json.loads(sys.argv[2] if len(sys.argv) > 2 else (sys.stdin.readline() or "{}"))
op = sys.argv[1]
result = {"launch": launch, "status": status, "tail": tail}[op](req)
print(json.dumps({"ok": True, **result} if op == "launch" else result))
`;

/** The status script's answer ({@link BACKGROUND_SCRIPT} `status`). */
/** The launch script's answer: whether this call launched the tag, and when the tag started. */
export function parseLaunchAnswer(stdout: string): { launched: boolean; startedAt: string } {
  const v = lastJsonLine(stdout, "launch") as Record<string, unknown> | null;
  if (
    v?.ok === true &&
    typeof v.startedAt === "string" &&
    Number.isFinite(Date.parse(v.startedAt)) &&
    (v.launch === "started" || v.launch === "already")
  ) {
    return { launched: v.launch === "started", startedAt: v.startedAt };
  }
  throw new Error("device-e2b: the sandbox's launch script gave an unreadable answer");
}

export type StatusAnswer =
  | { state: "running" }
  | { state: "exited"; code: number | null; timedOut?: true }
  | { state: "none"; ran: boolean };

function lastJsonLine(stdout: string, what: string): unknown {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`device-e2b: the sandbox's ${what} script gave no valid answer`);
  }
}

/** Reads the status script's answer; throws on anything else. */
export function parseStatusAnswer(stdout: string): StatusAnswer {
  const v = lastJsonLine(stdout, "status") as Record<string, unknown> | null;
  if (v?.state === "running") return { state: "running" };
  if (v?.state === "none" && typeof v.ran === "boolean") return { state: "none", ran: v.ran };
  if (v?.state === "exited") {
    const code = v.code;
    if (code === null && v.timedOut === true) return { state: "exited", code, timedOut: true };
    if (
      v.timedOut === undefined &&
      (code === null || (typeof code === "number" && Number.isSafeInteger(code)))
    ) {
      return { state: "exited", code };
    }
  }
  throw new Error("device-e2b: the sandbox's status script gave an unreadable answer");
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
  throw new Error("device-e2b: the sandbox's tail script gave an unreadable answer");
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
 * The status of a tag from the status script's answer: a tag nothing remembers is `unknown`.
 */
export function execStatus(answer: StatusAnswer): ExecStatus {
  if (answer.state === "running") return { state: "running" };
  if (answer.state === "exited")
    return { state: "exited", exitCode: answer.code, ...(answer.timedOut && { timedOut: true }) };
  return answer.ran ? { state: "exited", exitCode: null } : { state: "unknown" };
}

/** Throws unless `s` is a tag the kernel may name ({@link SANDBOX_TAG_RE}). */
export function checkTag(s: string): void {
  if (!SANDBOX_TAG_RE.test(s)) throw new Error("invalid sandbox tag");
}

/** The largest window one `backgroundTail` returns (the SDK's bound). */
export const TAIL_MAX_BYTES = DEVICE_BACKGROUND_TAIL_MAX_BYTES;
