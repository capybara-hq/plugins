"""Exercise the real staging and pack path with generated, temporary OCI records."""

import hashlib
import json
import os
import runpy
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
pins = runpy.run_path(str(root / "image/pins.py"))
archs = ("amd64", "arm64")


def digest(value):
    return "sha256:" + hashlib.sha256(value.encode()).hexdigest()


def index(folder, role):
    def save(obj, kind):
        raw = json.dumps(obj, sort_keys=True)
        h = digest(raw)
        (folder / h[7:]).write_text(raw)
        return {"mediaType": pins[kind], "size": len(raw), "digest": h}

    folder.mkdir()
    records = {}
    entries = []
    for arch in reversed(archs) if role == "egress" else archs:
        config = {
            "User": "1000:1000",
            "Labels": pins["labels"](pins["REV"], pins["RC"]),
        }
        if role == "egress":
            config.update(
                User="node",
                Cmd=["node", "/app/proxy.mjs"],
                Entrypoint=["docker-entrypoint.sh"],
            )
        layers = [digest("base-" + arch)]
        if role != "base":
            layers.append(digest(role + "-" + arch))
        platform = {"architecture": arch, "os": "linux"}
        c = save(
            dict(
                **platform, rootfs={"type": "layers", "diff_ids": layers}, config=config
            ),
            "CONFIG",
        )
        m = save(
            {"schemaVersion": 2, "mediaType": pins["MANIFEST"], "config": c}, "MANIFEST"
        )
        entries.append(dict(**m, platform=platform))
        records[arch] = (m["digest"], c["digest"])
    desc = save(
        {
            "schemaVersion": 2,
            "mediaType": pins["INDEX"],
            "manifests": entries,
            "annotations": pins["labels"](pins["REV"], pins["RC"]),
        },
        "INDEX",
    )
    return desc["digest"], records


class Acceptance(unittest.TestCase):
    def test_stage_and_pack(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            base, _ = index(work / "capybara-sandbox", "base")
            egress, proxies = index(work / "capybara-sandbox-egress", "egress")
            sandbox, devices = index(work / "capybara-sandbox-kubernetes", "device")
            versions = set()
            for arch in archs:
                with self.subTest(arch=arch):
                    args = SimpleNamespace(
                        arch=arch,
                        evidence=work,
                        index=sandbox,
                        revision=pins["REV"],
                        version=pins["RC"],
                        local=False,
                        out=work,
                    )
                    measured = digest("measured-" + arch)[7:]
                    with (
                        patch.dict(
                            pins["pins"].__globals__,
                            BASE=base,
                            EGRESS=egress,
                            REGISTRY="localhost/fixture",
                        ),
                        patch("platform.machine", return_value=arch),
                        patch(
                            "subprocess.check_output", return_value=measured + "\n"
                        ) as docker,
                    ):
                        pins["stage"](args)
                    docker.assert_called_once()
                    cmd = docker.call_args.args[0]
                    self.assertEqual(cmd[0:2], ["docker", "run"])
                    self.assertEqual(cmd[-4:-1], [devices[arch][1], "-I", "-c"])
                    self.assertIn("tree_digest", cmd[-1])
                    expected = {
                        "sandboxImage": "localhost/fixture-kubernetes@"
                        + devices[arch][0],
                        "egressImage": "localhost/fixture-egress@" + proxies[arch][0],
                        "agentDigest": measured,
                    }
                    dest = work / arch / "plugins/device-kubernetes"
                    self.assertEqual(
                        json.loads((dest / "images.json").read_text()), expected
                    )
                    package = json.loads((dest / "package.json").read_text())
                    self.assertTrue(package["private"])
                    self.assertEqual(package["files"].count("images.json"), 1)
                    versions.add(package["version"])
                    (dest / "node_modules").symlink_to(
                        root / "node_modules", target_is_directory=True
                    )
                    pack = runpy.run_path(str(root / "image/acceptance.py"))["pack"]
                    pack(
                        dest,
                        work / arch / "archives",
                        os.environ.get("DK2_PACK", "capybara-plugin"),
                        os.environ.get("DK2_BROKER"),
                    )
            self.assertEqual(len(versions), 2)


unittest.main()
