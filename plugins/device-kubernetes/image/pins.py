"""Stage a private acceptance package from approved OCI evidence and a loaded image."""

import argparse
import hashlib
import json
from pathlib import Path
import platform
import re
import shutil
import subprocess

INDEX = "application/vnd.oci.image.index.v1+json"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"
REV = "eab274bcfe6e44398d2ecd8d76d9101a5a9ae11f"
RC = "0.1.0-rc.47"
BASE = "sha256:f4693edd88f9b47a1984bf3047ae5edd66be69f717c565ef6b6db9a56833f6c5"
EGRESS = "sha256:4f91078e356dcbb01cd47f82160de64c5f4d1ced76d80e45a23733f1061e0e0b"
REGISTRY = "ghcr.io/capybara-hq/capybara-sandbox"
ROOT = Path(__file__).resolve().parents[1]


def require(ok):
    if not ok:
        raise ValueError("Invalid or inconsistent Kubernetes device image evidence")


def labels(revision, version):
    return {
        "org.opencontainers.image.source": "https://github.com/capybara-hq/plugins",
        "org.opencontainers.image.revision": revision,
        "org.opencontainers.image.version": version,
    }


def unique_keys(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


def blob(root, digest, descriptor=None):
    require(re.fullmatch("sha256:[0-9a-f]{64}", digest))
    data = (root / digest[7:]).read_bytes()
    require(hashlib.sha256(data).hexdigest() == digest[7:])
    if descriptor is not None:
        require(type(descriptor["size"]) is int and len(data) == descriptor["size"])
    return json.loads(data, object_pairs_hook=unique_keys)


def verify(root, digest, revision, version, local=None):
    index = blob(root, digest)
    require(index["schemaVersion"] == 2 and index["mediaType"] == INDEX)
    expected = labels(revision, version)
    if not local:
        for k, v in expected.items():
            if not k.endswith(".revision"):
                require(index["annotations"][k] == v)
    results = {}
    for item in index["manifests"]:
        p = item["platform"]
        arch = p["architecture"]
        if (
            arch == p["os"] == "unknown"
            and item.get("annotations", {}).get("vnd.docker.reference.type")
            == "attestation-manifest"
        ):
            continue
        require(
            p["os"] == "linux" and arch in ("amd64", "arm64") and arch not in results
        )
        require(item["mediaType"] == MANIFEST)
        m = blob(root, item["digest"], item)
        require(m["schemaVersion"] == 2 and m["mediaType"] == MANIFEST)
        c = m["config"]
        require(c["mediaType"] == CONFIG)
        config = blob(root, c["digest"], c)
        require(config["os"] == "linux" and config["architecture"] == arch)
        require(expected.items() <= config["config"]["Labels"].items())
        results[arch] = item["digest"], c["digest"], config
    require(set(results) == ({local} if local else {"arm64", "amd64"}))
    return results


def measure(config_id):
    # Docker resolves a full local image ID to the verified config and its rootfs diff IDs.
    script = """import runpy,socket
with socket.socket(): pass
agent=runpy.run_path("/opt/cap/supervisor")
agent["check_slots"]()
print(agent["tree_digest"]())"""
    digest = subprocess.check_output(
        [
            "docker",
            "run",
            "--rm",
            "--pull=never",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user=0:0",
            "--entrypoint=/usr/bin/python3",
            config_id,
            "-I",
            "-c",
            script,
        ],
        text=True,
        timeout=60,
    ).strip()
    require(re.fullmatch("[0-9a-f]{64}", digest))
    return digest


def pins(args):
    arch = args.arch
    require(
        platform.machine().lower()
        in {"arm64": ("arm64", "aarch64"), "amd64": ("x86_64", "amd64")}[arch]
    )
    require(re.fullmatch("[0-9a-f]{40}", args.revision))
    require(re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+(-rc[.][0-9]+)?", args.version))
    base = verify(args.evidence / "capybara-sandbox", BASE, REV, RC)[arch][2]
    egress = verify(args.evidence / "capybara-sandbox-egress", EGRESS, REV, RC)[arch]
    sandbox = verify(
        args.evidence / "capybara-sandbox-kubernetes",
        args.index,
        args.revision,
        args.version,
        arch if args.local else None,
    )[arch]
    layers = sandbox[2]["rootfs"]["diff_ids"]
    require(layers[:-1] == base["rootfs"]["diff_ids"] and len(layers) > 1)
    require(sandbox[2]["config"]["User"] == "1000:1000")
    require(
        egress[2]["config"]["User"] == "node"
        and egress[2]["config"]["Cmd"] == ["node", "/app/proxy.mjs"]
        and egress[2]["config"]["Entrypoint"] == ["docker-entrypoint.sh"]
    )
    repository = (
        "localhost/capybara-sandbox-kubernetes"
        if args.local
        else REGISTRY + "-kubernetes"
    )
    return dict(
        sandboxImage=repository + "@" + sandbox[0],
        egressImage=REGISTRY + "-egress@" + egress[0],
        agentDigest=measure(sandbox[1]),
    )


def stage(args):
    images = pins(args)
    dest = args.out / args.arch / "plugins/device-kubernetes"
    dest.mkdir(parents=True, exist_ok=False)
    for name in ("src", "guides", ".capybara-plugin"):
        shutil.copytree(ROOT / name, dest / name)
    for name in ("icon.svg", "README.md", "tsconfig.json", "package.json"):
        shutil.copyfile(ROOT / name, dest / name)
    version = json.loads((dest / "package.json").read_text())["version"]
    identity = hashlib.sha256(json.dumps(images, sort_keys=True).encode())
    for path in sorted(dest.rglob("*")):
        if path.is_file():
            identity.update(path.relative_to(dest).as_posix().encode() + b"\0")
            identity.update(hashlib.sha256(path.read_bytes()).digest())
    suffix = identity.hexdigest()
    acceptance = version + ".acceptance." + args.arch + ".h" + suffix
    for path in (
        dest / "package.json",
        dest / ".capybara-plugin/plugin.json",
        dest / "src/index.ts",
    ):
        text = path.read_text()
        require(text.count(version) == 1)
        path.write_text(text.replace(version, acceptance))
    pkg = json.loads((dest / "package.json").read_text())
    require(pkg["private"] is True)
    pkg["files"].append("images.json")
    (dest / "package.json").write_text(json.dumps(pkg, indent=2) + "\n")
    (dest / "images.json").write_text(json.dumps(images, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--index", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--arch", choices=["amd64", "arm64"], required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument(
        "--local", action="store_true", help="Single native OCI export, localhost only"
    )
    stage(parser.parse_args())
