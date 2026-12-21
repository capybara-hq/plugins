import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest

pins = runpy.run_path(str(Path(__file__).resolve().parents[1] / "image/pins.py"))


class Evidence(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def blob(self, obj, kind):
        data = json.dumps(obj).encode()
        h = hashlib.sha256(data).hexdigest()
        (self.root / h).write_bytes(data)
        return dict(digest="sha256:" + h, size=len(data), mediaType=pins[kind])

    def pair(self, arch, actual=None, revision=None):
        platform = dict(os="linux", architecture=arch)
        config = self.blob(
            dict(
                os="linux",
                architecture=actual or arch,
                config=dict(Labels=pins["labels"](revision or pins["REV"], pins["RC"])),
            ),
            "CONFIG",
        )
        m = self.blob(
            dict(mediaType=pins["MANIFEST"], schemaVersion=2, config=config), "MANIFEST"
        )
        return dict(**m, platform=platform)

    def read(self, entries):
        index = self.blob(
            dict(
                schemaVersion=2,
                mediaType=pins["INDEX"],
                manifests=entries,
                annotations=pins["labels"](pins["REV"], pins["RC"]),
            ),
            "INDEX",
        )
        return pins["verify"](self.root, index["digest"], pins["REV"], pins["RC"])

    def test_platform(self):
        a, b = self.pair("arm64"), self.pair("amd64")
        self.assertEqual(self.read([a, b])["arm64"][0], a["digest"])
        for entries in (
            [a],
            [a, b, a],
            [a, self.pair("amd64", "arm64")],
            [a, self.pair("amd64", revision="wrong")],
            [a, dict(b, mediaType=pins["CONFIG"])],
            [a, dict(b, size=1)],
        ):
            with self.assertRaises(ValueError):
                self.read(entries)
        (self.root / a["digest"][7:]).write_bytes(b"{}")
        with self.assertRaises(ValueError):
            self.read([a, b])


unittest.main()
