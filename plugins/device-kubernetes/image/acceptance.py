"""Pack a staged private directory, then check the exact bytes reported by the packer."""

import argparse
import hashlib
import json
import re
import subprocess
import tarfile
from pathlib import Path


def pack(dest, out, tool, broker):
    out.mkdir(parents=True, exist_ok=False)
    result = subprocess.run(
        [tool, "pack", str(dest), "--out", str(out)],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr + result.stdout)
    (archive,) = out.glob("*.tgz")
    (recorded,) = re.findall(r"sha256=([a-f0-9]{64})\b", result.stdout + result.stderr)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != recorded:
        raise ValueError("Archive differs from pack result")
    expected = dest / "images.json"
    with tarfile.open(archive, "r:gz") as tar:
        for name in ("images.json", "package.json"):
            (member,) = [m for m in tar if m.name == "package/" + name]
            if not member.isfile() or member.size > 4096:
                raise ValueError("Unexpected archive entry")
            data = tar.extractfile(member).read()
            if name == "images.json":
                if data != expected.read_bytes():
                    raise ValueError("Packed image pins differ from the staged file")
            else:
                source = json.loads((dest / name).read_bytes())
                packed = json.loads(data)
                if not source.get("private") or any(
                    source[k] != packed[k] for k in ("name", "version")
                ):
                    raise ValueError("Unexpected acceptance package identity")
    if broker is not None:
        subprocess.run(
            [
                "node",
                str(Path(__file__).with_name("review.mjs")),
                broker,
                str(archive),
                recorded,
                str(expected),
            ],
            check=True,
        )
    print(archive.name, "sha256=" + recorded, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--pack", required=True)
    parser.add_argument("--broker", required=True)
    args = parser.parse_args()
    pack(args.stage, args.out, args.pack, args.broker)
