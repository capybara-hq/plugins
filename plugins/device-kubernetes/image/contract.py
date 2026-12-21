# Inlined into the pinned supervisor at build time. Use its refusal and frame helpers.
import resource
from contextlib import ExitStack


def check_frame(verb, frame):
    if verb == "settle" and not exists(INCARNATION):
        need("incarnation" not in frame, "incarnation")
        return
    need(frame.get("incarnation") == current_incarnation(), "incarnation")
    if verb != "proc.verify":
        del frame["incarnation"]


def seccomp(text):
    values = [
        line[8:].strip() for line in text.splitlines() if line.startswith("Seccomp:")
    ]
    if len(values) != 1 or values[0] not in ("0", "1", "2"):
        raise Refusal("invalid_state", "Cannot determine seccomp mode.")
    return int(values[0])


def limit_processes():
    limits = (1024, 1024)
    resource.setrlimit(resource.RLIMIT_NPROC, limits)
    if resource.getrlimit(resource.RLIMIT_NPROC) != limits:
        raise Refusal("invalid_state", "Cannot enforce process limit.")


def check_slots():
    try:
        service_groups()
        if drop_ids(SVC) == (1100, 1100) and drop_ids(SANDBOX) == (1000, 1000):
            return
    except (KeyError, Refusal):
        pass
    raise Refusal("layout_invalid", "Invalid service identity.")


DIR_FLAGS = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


def directory(parent, name, uid, gid, mode, children=()):
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
        created = True
    except FileExistsError:
        created = False
    # No DAC_OVERRIDE in the pod. A private leaf may belong to a different uid.
    flags = DIR_FLAGS if created or children else DIR_FLAGS | getattr(os, "O_PATH", 0)
    try:
        fd = os.open(name, flags, dir_fd=parent)
    except OSError:
        raise Refusal("layout_invalid", "Invalid workspace directory.")
    try:
        if created:
            try:
                os.fchmod(fd, mode)
                os.fchown(fd, uid, gid)
            except PermissionError:
                raise Refusal(
                    "layout_unsupported", "Storage must support root ownership."
                )
        info = os.fstat(fd)
        if (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) != (uid, gid, mode):
            raise Refusal("layout_invalid", "Unexpected workspace owner or mode.")
        for child in children:
            directory(fd, *child)
    finally:
        os.close(fd)


def layout():
    check_slots()
    with ExitStack() as stack:

        def mount(path):
            fd = os.open(path, DIR_FLAGS)
            stack.callback(os.close, fd)
            return fd

        try:
            root = mount("/mnt/fs")
            for path, mode in ((RUN_CAP, 0o755), ("/tmp", 0o1777)):
                fd = mount(path)
                if os.fstat(fd).st_uid or os.fstat(fd).st_gid:
                    raise Refusal("layout_invalid", "Invalid memory volume owner.")
                os.fchmod(fd, mode)
                if stat.S_IMODE(os.fstat(fd).st_mode) != mode:
                    raise Refusal("layout_invalid", "Invalid memory volume mode.")
            directory(root, "ws", 1000, 1000, 0o755)
            directory(root, "skills", 0, 0, 0o755)
            directory(
                root,
                "state",
                0,
                0,
                0o755,
                (
                    ("cmd", 0, 0, 0o755, (("spool", 0, 1000, 0o750),)),
                    ("stops", 0, 0, 0o755),
                    ("root", 0, 0, 0o700, (("staging", 0, 0, 0o700),)),
                    ("svc", 1100, 1100, 0o700),
                ),
            )
        except PermissionError:
            raise Refusal("layout_unsupported", "Storage must support root ownership.")
        except OSError:
            raise Refusal("layout_invalid", "Invalid layout mount.")
