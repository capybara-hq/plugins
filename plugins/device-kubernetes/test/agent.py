"""Exercise the assembled supervisor without starting a container."""

import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

build = runpy.run_path(str(Path(__file__).resolve().parents[1] / "image/build.py"))
source = build["assemble"](Path(sys.argv.pop(1)))
agent = {"__name__": "contract"}
exec(compile(source, "supervisor", "exec"), agent)
Refusal = agent["Refusal"]


class Supervisor(unittest.TestCase):
    def test_frames(self):
        for verb in agent["SUBCOMMANDS"]:
            for frame in ({}, {"incarnation": "old"}):
                with (
                    self.subTest(verb=verb),
                    patch.dict(
                        agent,
                        exists=lambda p: True,
                        current_incarnation=lambda: "current",
                    ),
                    self.assertRaises(Refusal),
                ):
                    agent["check_frame"](verb, frame.copy())
        with patch.dict(agent, exists=lambda p: False):
            agent["check_frame"]("settle", {})
            with self.assertRaises(Refusal):
                agent["check_frame"]("settle", {"incarnation": None})
        with patch.dict(agent, current_incarnation=lambda: "current"):
            f = {"incarnation": "current"}
            agent["check_frame"]("file.stat", f)
            self.assertEqual(f, {})

    def test_dispatch_checks_before_handlers(self):
        for name, (user, arity, _, _) in agent["SUBCOMMANDS"].items():
            if name == "settle":
                continue
            argv = ["supervisor", name] + ([] if arity == "none" else ["id"])
            dispatch = Mock(side_effect=AssertionError("unexpected dispatch"))
            with (
                self.subTest(name=name),
                patch.dict(
                    agent,
                    prctl=Mock(),
                    require_user=Mock(),
                    tree_digest=lambda: "a" * 64,
                    current_incarnation=lambda: "fresh",
                    run_dropped=dispatch,
                    require_hardened=dispatch,
                    read_frame=lambda: dict(
                        v=2, agentDigest="a" * 64, incarnation="old"
                    ),
                ),
                patch.dict(os.environ),
                patch("os.umask"),
                self.assertRaises(Refusal) as error,
            ):
                agent["main"](argv)
            self.assertEqual(error.exception.message, "Invalid field: incarnation")

    def test_seccomp(self):
        self.assertEqual(agent["seccomp"]("Seccomp:\t2\nSeccomp_filters: 1"), 2)
        for text in ("", "Seccomp: 2\nSeccomp: 2", "Seccomp: 2junk"):
            with self.assertRaises(Refusal):
                agent["seccomp"](text)

    def test_limits(self):
        with (
            patch("resource.setrlimit") as setter,
            patch("resource.getrlimit", return_value=(1, 2)),
        ):
            with self.assertRaises(Refusal):
                agent["limit_processes"]()
            setter.assert_called_once_with(
                __import__("resource").RLIMIT_NPROC, (1024, 1024)
            )

    def test_directory(self):
        with tempfile.TemporaryDirectory() as root:
            fd = os.open(root, os.O_DIRECTORY)
            self.addCleanup(os.close, fd)

            def ensure():
                agent["directory"](fd, "ws", os.getuid(), os.getgid(), 0o755)

            ensure()
            ensure()
            p = Path(root) / "ws"
            p.chmod(0o777)
            with self.assertRaises(Refusal):
                ensure()
            p.rmdir()
            p.symlink_to(root)
            with self.assertRaises(Refusal):
                ensure()
            p.unlink()
            p.touch()
            with self.assertRaises(Refusal):
                ensure()
            p.unlink()
            with (
                patch("os.fchown", side_effect=PermissionError()),
                self.assertRaises(Refusal) as err,
            ):
                ensure()
            self.assertEqual(err.exception.code, "layout_unsupported")

    def test_slot_identity(self):
        with (
            patch("pwd.getpwnam", return_value=Mock(pw_uid=1110, pw_gid=1110)),
            patch("grp.getgrnam", return_value=Mock(gr_gid=1110)),
            self.assertRaises(Refusal),
        ):
            agent["check_slots"]()


unittest.main()
