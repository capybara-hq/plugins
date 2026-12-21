"""Build the Kubernetes variant only against the reviewed rc.47 agent."""

import hashlib
from pathlib import Path
import runpy
import socket


def assemble(root):
    hashes = {
        "init": "7ff9512edec563f44ce8d6592ec0d724f4f14d913c04456bac4e3695b02e9ef3",
        "supervisor": "26b64183e5c2284ad8faccffd2c10dca7d28dc2fc942ce1ad4bfc746d6e1ea1c",
    }
    if {
        p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in root.iterdir()
    } != hashes:
        raise ValueError("Unexpected base agent")
    source = (root / "supervisor").read_text()

    def replace(old, new, count=1):
        nonlocal source
        if source.count(old) != count:
            raise ValueError("Unexpected supervisor contract")
        source = source.replace(old, new)

    helpers = Path(__file__).with_name("contract.py").read_text()
    replace("def main(argv):", helpers + "\n\ndef main(argv):")
    gate = "    if len(argv) < 2 or argv[1] not in SUBCOMMANDS:"
    replace(
        gate,
        """    if len(argv) == 3 and argv[1] == "layout":
        require_user(ROOT)
        compare_digest({"agentDigest": argv[2]}, tree_digest())
        layout()
        return {"layout": True}
"""
        + gate,
    )
    # A second unpinned settle must fail even if both arrived before incarnation creation.
    replace(
        "    ctx.ids = ids\n",
        """    ctx.ids = ids
    if argv[1] != "settle":
        check_frame(argv[1], ctx.frame)
""",
    )
    replace(
        "            ctx.lock = lock.fileno()",
        """            if ctx.verb == "settle":
                check_frame(ctx.verb, ctx.frame)
            ctx.lock = lock.fileno()""",
    )
    replace(
        """    if ctx.verb.startswith("service."):
        need(ctx.frame.pop("incarnation", None) == ctx.incarnation, "incarnation")
""",
        "",
    )
    replace(
        '    return {"contract": CONTRACT,',
        """    with open("/proc/self/status", encoding="ascii", errors="replace") as status:
        mode = seccomp(status.read())
    return {"seccomp": mode, "contract": CONTRACT,""",
    )
    for spaces in (4, 8):
        line = "\n" + " " * spaces + "os.setgroups([])"
        replace(line, "\n" + " " * spaces + "limit_processes()" + line)
    return source


if __name__ == "__main__":
    root = Path("/opt/cap")
    target = root / "supervisor"
    target.write_text(assemble(root))
    with socket.socket():
        pass
    agent = runpy.run_path(str(target))
    agent["check_slots"]()
    print(agent["tree_digest"]())
