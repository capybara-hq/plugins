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
 * A command runs as the sandbox user through `docker exec`. A foreground command
 * keeps the exec attached. A background command runs under a small supervisor (BACKGROUND_SCRIPT)
 * that the exec only starts: it outlives the exec's connection, spools the command's output as
 * framed chunks and records its exit code under BACKGROUND_DIR. The egress proxy records
 * registration and stop barriers in a separate volume mounted read-only in the sandbox.
 * Both volumes survive suspension and instance replacement until the file system is removed.
 */

/**
 * The directory of the background spools, exit records and supervisor pids: the device's own
 * volume (`<name>-bg`), so the records live as long as the file system, across suspend and resume.
 */
export const BACKGROUND_DIR = "/var/lib/capybara/bg";

/**
 * The newest finished background commands whose output spool a start keeps; older spools are
 * removed after any managed retention expires. The exit records and start markers are a few
 * bytes each and are never removed: a tag's record lives as long as the device.
 */
export const BACKGROUND_KEEP = 64;

/** The most hosts one `network` report lists, as the SDK bounds it. */
export const NETWORK_REPORT_MAX = EXEC_NETWORK_REPORT_MAX;

/**
 * Both launch paths use the same Linux child subreaper. Even a double fork into a
 * new session is adopted here when its parent dies. A stop is complete only after
 * waitpid proves there are no children. A crashed or frozen supervisor leaves its
 * active marker on tmpfs, so cancellation stays owed until a cold stop.
 */
export const BACKGROUND_SCRIPT = `
import ctypes, fcntl, json, os, selectors, signal, struct, subprocess, sys, time
from contextlib import ExitStack

D = ${JSON.stringify(BACKGROUND_DIR)}
KEEP = ${BACKGROUND_KEEP}
S = os.path.join(D, "spool")
R = os.path.join(D, "run")
H = "/var/lib/capybara/history/tags/"


def path(tag, ext):
    if ext in (".spool", ".trunc"):
        return os.path.join(S, tag + ext)
    if ext == ".pid":
        return os.path.join(R, tag + ext)
    if ext == ".active":
        return "/tmp/.capybara-active-" + tag
    return os.path.join(D, tag + ext)


def exists(name):
    try:
        os.lstat(name)
        return True
    except FileNotFoundError:
        return False


def prune():
    spools = []
    for entry in os.scandir(S):
        if entry.name.endswith(".spool"):
            try:
                spools.append((entry.stat().st_mtime_ns, entry.name[:-6]))
            except FileNotFoundError:
                pass
    for _, tag in sorted(spools)[:-KEEP]:
        try:
            with open(path(tag, ".exit")) as f:
                if json.load(f).get("retainUntilMs", 0) > time.time() * 1000:
                    continue
            for ext in (".spool", ".trunc"):
                if exists(path(tag, ext)):
                    os.unlink(path(tag, ext))
        except (OSError, ValueError, AttributeError):
            pass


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


def write_all(stream, data):
    remaining = memoryview(data)
    while remaining:
        count = stream.write(remaining)
        if not count:
            raise IOError("Incomplete command output write")
        remaining = remaining[count:]


def cancel(req):
    try:
        open(path(req["tag"], ".cancel"), "x").close()
    except FileExistsError:
        pass


def supervise(req, ready=None):
    tag = req["tag"]
    managed = req.get("background", {})
    retain = managed.get("retainUntilMs", 0)
    if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise RuntimeError("Cannot supervise the command's process tree")
    # The proxy owns the inode. Neither a workspace rename nor deleting a
    # sandbox marker can release this lock while its supervisor is alive.
    if not req.get("orphan"):
        registration = open(H + tag, "rb")
        # A status reader can briefly hold a shared lock. Recheck the
        # durable stop after acquiring exclusive ownership below.
        fcntl.flock(registration, fcntl.LOCK_EX)
    os.makedirs(R, mode=0o700, exist_ok=True)
    with open(path(tag, ".active"), "x") as f:
        f.write(str(os.getpid()))
    with open(path(tag, ".pid"), "w") as f:
        f.write(str(os.getpid()))
    code = None
    timed_out = False
    dropped = False
    stopped = lambda: exists(H + tag + ".stopped") or exists(path(tag, ".cancel"))
    try:
        with ExitStack() as stack:
            if stopped():
                raise RuntimeError("Command already stopped")
            if managed and retain <= time.time() * 1000:
                raise RuntimeError("Output retention has expired")
            if ready is not None:
                os.makedirs(S, mode=0o700, exist_ok=True)
                prune()
                spool = stack.enter_context(open(path(tag, ".spool"), "xb", buffering=0))
                if managed:
                    target = managed["outputPath"]
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    artifact = stack.enter_context(open(target, "xb", buffering=0))
            if stopped():
                raise RuntimeError("Command already stopped")
            end = time.monotonic() + req["seconds"]
            proc = subprocess.Popen(["/bin/bash", "-c", req["command"]], start_new_session=True,
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE if ready is not None else None,
                stderr=subprocess.PIPE if ready is not None else None)
            open(path(tag, ".ran"), "x").close()
            if ready is not None:
                os.write(ready, b"1")
                os.close(ready)
                sel = stack.enter_context(selectors.DefaultSelector())
                sel.register(proc.stdout, selectors.EVENT_READ, b"O")
                sel.register(proc.stderr, selectors.EVENT_READ, b"E")
                room = req["maxOut"]

            def pump(timeout):
                nonlocal dropped, room
                events = sel.select(timeout)
                for key, _ in events:
                    data = os.read(key.fileobj.fileno(), 65536)
                    if not data:
                        sel.unregister(key.fileobj)
                        continue
                    if managed:
                        write_all(artifact, data)
                    if len(data) > room:
                        dropped = True
                        data = data[:room]
                    if data:
                        room -= len(data)
                        write_all(spool, key.data + struct.pack(">I", len(data)) + data)
                return bool(events)

            while not stopped() and time.monotonic() < end:
                if ready is None or not sel.get_map():
                    try:
                        code = proc.wait(timeout=0.05)
                        break
                    except subprocess.TimeoutExpired:
                        continue
                pump(0.05)
            # The deadline must actually end the child. A completed command may
            # still have open output pipes in a descendant.
            if ready is not None and code is None and not stopped() and time.monotonic() >= end:
                code = proc.poll()
                if code is None:
                    proc.kill()
                    code = proc.wait()
                    timed_out = code == -signal.SIGKILL and not stopped()
            if ready is not None and sel.get_map():
                # Reap inherited writers before reading the remaining pipe buffers.
                # After the tree is gone both descriptors should yield data or EOF.
                # Publish a recovered exit code only once the final writes succeed.
                recovered, code = code, None
                drain()
                while sel.get_map():
                    if not pump(0):
                        dropped = True
                        break
                code = recovered
    finally:
        drain()
        if dropped:
            open(path(tag, ".trunc"), "w").close()
        tmp = path(tag, ".exit.tmp")
        with open(tmp, "w") as f:
            json.dump({"code": code if ready is not None and code is not None and code >= 0 else None,
                       **({"timedOut": True} if timed_out and not stopped() else {}),
                       "retainUntilMs": retain}, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path(tag, ".exit"))
        os.unlink(path(tag, ".pid"))
        os.unlink(path(tag, ".active"))
    return code if code is not None and code >= 0 else 137


def launch(req):
    read, write = os.pipe()
    if os.fork() != 0:
        os.close(write)
        if os.read(read, 1) != b"1":
            raise RuntimeError("Supervisor did not confirm launch")
        return "started"
    os.close(read)
    os.setsid()
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    if os.fork() != 0:
        os._exit(0)
    try:
        supervise(req, write)
    finally:
        os._exit(0)


def active(tag):
    try:
        with open(H + tag, "rb") as registration:
            fcntl.flock(registration, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except FileNotFoundError:
        pass
    return exists(path(tag, ".active"))


def verify(req):
    pending = set(req["tags"])
    end = time.monotonic() + 2
    while pending:
        for tag in list(pending):
            if exists(H + tag + ".stopped") and not active(tag):
                pending.remove(tag)
        if not pending or time.monotonic() >= end:
            break
        time.sleep(0.025)
    return [t for t in req["tags"] if t not in pending]


def status(req):
    tag = req["tag"]
    # Read the irreversible evidence before testing liveness. Otherwise a
    # launch in between could look like an already completed command.
    launched = exists(path(tag, ".ran"))
    stopped = exists(H + tag + ".stopped")
    if active(tag):
        return {"state": "running"}
    try:
        with open(path(tag, ".exit")) as f:
            record = json.load(f)
            return {"state": "exited", "code": record["code"],
                    **({"timedOut": record["timedOut"]} if "timedOut" in record else {})}
    except FileNotFoundError:
        pass
    if launched or stopped:
        return {"state": "exited", "code": None}
    return {"state": "none"}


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


op = sys.argv[1]
if op == "exec":
    sys.exit(supervise(json.loads(sys.argv[2])))
req = json.loads(sys.stdin.readline() or "{}")
result = {"cancel": cancel, "launch": launch, "status": status, "tail": tail, "verify": verify}[op](req)
print(json.dumps({"ok": True, "launch": result} if op == "launch" else result))
`;

/** The status script's answer ({@link BACKGROUND_SCRIPT} `status`). */
export type StatusAnswer =
  | { state: "running" }
  | { state: "exited"; code: number | null; timedOut?: true }
  | { state: "none" };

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
  if (v?.state === "none") return { state: "none" };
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
  if (answer.state === "exited")
    return {
      state: "exited",
      exitCode: answer.code,
      ...(answer.timedOut && { timedOut: true }),
      ...net,
    };
  return known ? { state: "running", ...net } : { state: "unknown" };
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
