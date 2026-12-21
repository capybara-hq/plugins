"""Exercise a loaded sandbox by immutable local config ID on a native Docker runner."""

import json
import re
import struct
import subprocess
import sys
import time
import uuid


def docker(*args, data=b""):
    return (
        subprocess.run(
            ["docker", *args],
            input=data,
            stdout=subprocess.PIPE,
            check=True,
            timeout=100,
        )
        .stdout.strip()
        .decode()
    )


def check(value):
    if not value:
        raise AssertionError("Native Kubernetes agent contract failed")


image = sys.argv[1]
check(re.fullmatch("sha256:[0-9a-f]{64}", image))
agent = "/opt/cap/supervisor"
flags = [
    "--pull=never",
    "--user=0:0",
    "--network=none",
    "--read-only",
    "--security-opt=no-new-privileges",
    "--cap-drop=ALL",
    *["--cap-add=" + cap for cap in ["CHOWN", "KILL", "SETGID", "SETUID"]],
    "--tmpfs=/tmp:mode=1777",
    "--tmpfs=/run/cap:mode=0755",
]
volume = "dk2-" + uuid.uuid4().hex
docker("volume", "create", volume)
try:
    layout = docker(
        "run",
        "--rm",
        "-i",
        *flags[:-2],
        "--tmpfs=/tmp:mode=0777",
        "--tmpfs=/run/cap:mode=0777",
        "--mount=type=volume,src=" + volume + ",dst=/mnt/fs,volume-nocopy",
        "--entrypoint=/usr/bin/python3",
        image,
        "-I",
        "-",
        data=b"""
import json,os,runpy,stat,subprocess
path="/opt/cap/supervisor"
digest=runpy.run_path(path)["tree_digest"]()
def call(pin=digest,code=None):
    p=subprocess.run([path,"layout",pin],capture_output=True)
    reply=json.loads(p.stdout[4:])
    if code:
        assert p.returncode and reply["error"]["code"]==code,reply
    else:
        assert not p.returncode,reply
call("bad","agent_digest_mismatch")
assert not os.listdir("/mnt/fs")
os.symlink("/tmp","/mnt/fs/ws")
call(code="layout_invalid")
os.unlink("/mnt/fs/ws")
call()
call()
for name,mode in (("/tmp",0o1777),("/run/cap",0o755)):
    assert stat.S_IMODE(os.stat(name).st_mode)==mode
svc=os.stat("/mnt/fs/state/svc")
assert svc.st_uid==svc.st_gid==1100 and stat.S_IMODE(svc.st_mode)==0o700
assert not os.listdir("/mnt/fs/state/stops")
os.chmod("/mnt/fs/skills",0o777)
call(code="layout_invalid")
os.chmod("/mnt/fs/skills",0o755)
print(digest)
""",
    )
    check(re.fullmatch("[a-f0-9]{64}", layout))

    def mount(sub, path):
        return (
            "--mount=type=volume,src="
            + volume
            + ",volume-nocopy,volume-subpath="
            + sub
            + ",dst="
            + path
        )

    container = docker(
        "run",
        "-d",
        *flags,
        mount("ws", "/workspace"),
        mount("state", "/var/lib/capybara"),
        mount("skills", "/skills") + ",readonly",
        mount("skills", "/opt/capybara/skills"),
        "--entrypoint=/opt/cap/init",
        image,
    )
    try:

        def request(verb, *ids, refuse=False, **fields):
            body = json.dumps(
                dict(v=2, agentDigest=layout, **fields),
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
            result = subprocess.run(
                ["docker", "exec", "-i", container, agent, verb, *ids],
                input=struct.pack(">I", len(body)) + body,
                stdout=subprocess.PIPE,
                timeout=65,
            )
            raw = result.stdout
            check(struct.unpack(">I", raw[:4])[0] == len(raw) - 4)
            frame = json.loads(raw[4:])
            check(frame["t"] == "result")
            if refuse:
                check(
                    result.returncode == 1
                    and not frame["ok"]
                    and frame["error"]["code"] == "invalid_frame"
                )
                return
            if result.returncode or not frame["ok"]:
                raise AssertionError((verb, frame.get("error")))
            return frame["value"]

        now = int(time.time() * 1000)
        token = request("settle", now=now, live=[])["incarnation"]
        request("settle", now=now, live=[], refuse=True)
        request("harden", incarnation=str(uuid.uuid4()), refuse=True)
        request("harden", incarnation=token)
        version = request("version", incarnation=token)
        check(version["seccomp"] == 2 and version["treeSha256"] == layout)
        request("file.stat", path="/workspace", refuse=True)
        check(request("file.stat", incarnation=token, path="/workspace")["isDir"])
        tag = str(
            uuid.UUID(int=(int(time.time() * 1000) << 80) | (7 << 76) | (2 << 62))
        )
        command = "/usr/bin/python3 -I -c 'import resource,socket; socket.socket(); print(resource.getrlimit(resource.RLIMIT_NPROC))'"
        request(
            "exec",
            tag,
            incarnation=token,
            runAs="sandbox",
            command=command,
            cwd="/workspace",
            env={},
            timeoutMs=5000,
            maxOutputBytes=1024,
        )
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            status = request("status", tag, incarnation=token)
            if status["state"] == "exited":
                break
        check(status.get("exitCode") == 0)
        tail = request("tail", tag, incarnation=token, offset=0, maxBytes=1024)
        check("".join(c["text"] for c in tail["chunks"]).strip() == "(1024, 1024)")
        print("Native protocol passed", layout)
    finally:
        docker("rm", "-f", container)
finally:
    docker("volume", "rm", volume)
